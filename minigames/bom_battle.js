// =====================================
// minigames/bom_battle.js
// 爆弾バトル プラグイン
// ★スコア表記をハート(❤️🖤)に変更し、ランキングもライフベースに
// ★アイテムをカウントダウン(3)のタイミングで一気出し
// ★マルチプレイ時、生存者が1人になった時点で早期終了する機能を追加
// =====================================

window.MinigamePlugins = window.MinigamePlugins || {};

window.MinigamePlugins['bom_battle'] = {
    hp: 3,
    maxHp: 3,
    invincibleTimer: 0,
    isPlaying: false,
    isPrepared: false, 
    settings: null,    
    timeLimit: 3,
    remainTime: 0,
    hpUI: null,
    totalParticipants: 1, // マルチプレイ判定用
    
    originalPlaceFieldItem: null,
    remoteHPs: {}, // id -> { hp, sprite }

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
        console.log("[Bom Battle] Initializing...");
        this.isPlaying = false;
        this._retired = false;
        this.isPrepared = false;
        this.hp = this.maxHp;
        this.invincibleTimer = 0;
        this.settings = settings;
        this.timeLimit = settings && settings.time ? parseInt(settings.time, 10) : 3;
        this.remainTime = this.timeLimit * 60; // 開始前に満点化しないよう初期化
        this.remoteHPs = {};
        this.remoteHpValues = {};
        this.prevKbTimer = 0;
        this._finishNotified = false;
        this._retireScoreValue = null;
        this._origMaxItems = null;
    },

    // ライフ数からハートの文字列を生成
    getHeartsString: function(hp) {
        let hearts = '';
        for (let i = 0; i < this.maxHp; i++) {
            if (i < hp) hearts += '❤️';
            else hearts += '🖤';
        }
        return hearts;
    },

    // 順位ソート用のスコア（HP優先、同点なら長く生きた方が上）
    getScoreValue: function() {
        if (this._isMyRetired() && this._retireScoreValue !== null) return this._retireScoreValue;
        const limitSec = this.timeLimit * 60;
        const survivedSec = Math.min(limitSec, Math.max(0, limitSec - this.remainTime));
        return Math.max(0, this.hp) * 10000 + survivedSec;
    },
    getScoreString: function() { return this.getHeartsString(Math.max(0, this.hp)); },
    getStatusString: function() {
        if (this._isMyRetired()) return "リタイア";
        return this.isPlaying ? "生存中" : "終了";
    },

    // 3,2,1のカウントダウンが開始された瞬間に1度だけ呼ばれる準備処理
    prepareGame: function() {
        this.totalParticipants = window.MinigameManager && window.MinigameManager.resultData ? window.MinigameManager.resultData.length : 1;

        if (window.ItemSystem) {
            window.ItemSystem.forceItemType = 'bomb'; 
            window.ItemSystem.isStackable = true;     
            let baseItems = this.settings && this.settings.items ? parseInt(this.settings.items, 10) : 0;
            if (this._origMaxItems === null) this._origMaxItems = window.ItemSystem.maxItems;
            window.ItemSystem.maxItems = baseItems + 3; // 指定数 + 3 個

            this.originalPlaceFieldItem = window.ItemSystem.placeFieldItem;
            window.ItemSystem.placeFieldItem = function(id, pos) {
                if (typeof scene === 'undefined' || !scene) return;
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
                ctx.fillStyle = '#ffcc00'; 
                ctx.fillText('💣', 64, 64); // ❓から💣に変更
                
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
            }.bind(window.ItemSystem);

            // ★ 提案者（ホスト役）のみが一気にアイテムを出現させる（二重生成防止）
            const myId = this._myId();
            let isProposer = true;
            if (window.MinigameManager && window.MinigameManager.currentProposal) {
                const pid = window.MinigameManager.currentProposal.proposerId;
                if (String(pid) !== myId && String(pid) !== 'host_123') isProposer = false;
            }
            if (isProposer) {
                let currentCount = Object.keys(window.ItemSystem.fieldItems).length;
                let spawnCount = window.ItemSystem.maxItems - currentCount;
                for(let i=0; i<spawnCount; i++) {
                    window.ItemSystem.spawnNewItem(true);
                }
            }
        }

        // UI（自分のハート）を表示
        this.createUI();
        
        // 初期状態のスコア同期を送信（観戦・不参加・リタイア済みは送らない）
        const myId = this._myId();
        if (this._canSyncScore() && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_update_score',
                userId: myId,
                scoreValue: this.getScoreValue(),
                scoreText: this.getHeartsString(this.hp),
                statusText: "",
                isRetired: this._isMyRetired()
            });
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'sync_hp', id: myId, hp: this.hp }
            });
        }
    },

    start: function() {
        console.log("[Bom Battle] Game Started!");
        this.isPlaying = true;
        this.remainTime = this.timeLimit * 60;
    },

    // 早期終了・時間切れの共通終了処理（他クライアントへも終了を伝播する）
    finishBattle: function(reason, broadcast) {
        if (this._finishNotified) return;
        this._finishNotified = true;
        const wasPlaying = this.isPlaying;
        this.isPlaying = false;
        if (broadcast && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'bom_finish', reason: reason, userId: this._myId() }
            });
        }
        if (window.MinigameManager && window.MinigameManager.resultData) {
            const myData = window.MinigameManager.resultData.find(d => String(d.id) === this._myId());
            if (myData && !myData.isRetired && this._isParticipant() && !window.isSpectatorMode) {
                myData.scoreValue = this.getScoreValue();
                myData.scoreText = this.getHeartsString(Math.max(0, this.hp));
                myData.statusText = "生存クリア";
            }
            window.MinigameManager.endGame();
        }
        return wasPlaying;
    },

    update: function(delta) {
        if (!this.isPrepared) {
            this.isPrepared = true;
            this.prepareGame();
        }

        this.updateRemoteHPs();

        if (!this.isPlaying) return;

        this.remainTime -= delta;

        // ★ 生存者1人以下による早期終了判定（マルチプレイ時のみ）
        if (this.totalParticipants >= 2) {
            let aliveCount = 0;
            if (window.MinigameManager && window.MinigameManager.resultData) {
                window.MinigameManager.resultData.forEach(d => {
                    if (!d.isRetired) aliveCount++;
                });
            }
            if (aliveCount <= 1) {
                // remainTime を 0 に潰す前にスコアを確定し、爆死側へも終了を伝える
                this.finishBattle('last_survivor', true);
                return;
            }
        }

        // 時間切れによる終了判定
        if (this.remainTime <= 0) {
            this.remainTime = 0;
            this.finishBattle('time_up', true);
            return;
        }

        let m = Math.floor(this.remainTime / 60);
        let s = Math.floor(this.remainTime % 60);
        let timeStr = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        if (window.MinigameUI) window.MinigameUI.updateTimer(timeStr);

        // 無敵時間と点滅
        if (this.invincibleTimer > 0) {
            this.invincibleTimer -= delta;
            
            if (typeof player !== 'undefined' && player && !window.isSpectatorMode) {
                const isVisible = Math.floor(this.invincibleTimer * 10) % 2 === 0;
                player.traverse(child => {
                    if (child.isMesh) child.visible = isVisible;
                });
            }
            
            if (this.invincibleTimer <= 0) {
                this.invincibleTimer = 0;
                if (typeof player !== 'undefined' && player) {
                    player.traverse(child => {
                        if (child.isMesh) child.visible = true;
                    });
                }
            }
        }

        // 爆風によるダメージ（立ち上がりのみ判定し、無敵明けの遅延被弾を防ぐ）
        {
            let kb = null;
            if (window.ItemEffects && window.ItemEffects.knockback) kb = window.ItemEffects.knockback;
            else if (window.ItemSystem && window.ItemSystem.knockback) kb = window.ItemSystem.knockback;
            const kbTimer = kb ? kb.timer : 0;
            if (!window.isSpectatorMode && !this._isMyRetired() && this._isParticipant() &&
                this.invincibleTimer <= 0 && kbTimer > 0 && this.prevKbTimer <= 0) {
                this.takeDamage();
            }
            this.prevKbTimer = kbTimer;
        }
    },

    takeDamage: function() {
        if (!this.isPlaying || window.isSpectatorMode || this._isMyRetired() || !this._isParticipant()) return;
        if (this.hp <= 0) return;
        this.hp--;
        this.updateHPUI();
        
        if (typeof window.addLog === 'function') {
            window.addLog(`<span style="color:#ff4444;">爆発に巻き込まれた！ 残りライフ: ${this.hp}</span>`, 'sys');
        }

        const myId = this._myId();
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            if (this.hp > 0 && this._canSyncScore()) {
                window.MultiplayerManager.sendData({
                    type: 'mg_update_score',
                    userId: myId,
                    scoreValue: this.getScoreValue(),
                    scoreText: this.getHeartsString(this.hp),
                    statusText: "",
                    isRetired: this._isMyRetired()
                });
            }
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'sync_hp', id: myId, hp: Math.max(0, this.hp) }
            });
        }

        if (this.hp <= 0) {
            this.isPlaying = false; 
            if (window.MinigameManager) window.MinigameManager.executeRetire();
        } else {
            this.invincibleTimer = 2.0;
        }
    },

    disposeHPSprite: function(id) {
        const rhp = this.remoteHPs[id];
        if (!rhp) return;
        if (rhp.sprite) {
            if (rhp.sprite.parent) rhp.sprite.parent.remove(rhp.sprite);
            if (rhp.sprite.material) {
                if (rhp.sprite.material.map) rhp.sprite.material.map.dispose();
                rhp.sprite.material.dispose();
            }
        }
        delete this.remoteHPs[id];
    },

    updateRemoteHPs: function() {
        if (!window.MultiplayerManager) return;
        const others = window.MultiplayerManager.otherPlayers;

        // 退室したプレイヤーのスプライトを破棄する
        for (let id in this.remoteHPs) {
            if (!others[id]) {
                this.disposeHPSprite(id);
                delete this.remoteHpValues[id];
            }
        }

        for (let id in others) {
            let p = others[id];
            
            if (p.isSpectator || !p.mesh) {
                this.disposeHPSprite(id);
                continue;
            }

            if (p.mesh && !this.remoteHPs[id]) {
                const knownHp = (typeof this.remoteHpValues[id] === 'number') ? this.remoteHpValues[id] : this.maxHp;
                const sprite = this.createHPSprite(knownHp);
                sprite.position.y = 2.0;
                p.mesh.add(sprite);
                this.remoteHPs[id] = { hp: knownHp, sprite: sprite };
            }
        }
    },

    createHPSprite: function(hp) {
        const canvas = document.createElement('canvas');
        canvas.width = 256; canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.font = '30px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        
        let hearts = '';
        for(let i=0; i<this.maxHp; i++) {
            if(i < hp) hearts += '❤️';
            else hearts += '🖤';
        }
        ctx.fillText(hearts, 128, 32);
        
        const tex = new THREE.CanvasTexture(canvas);
        tex.needsUpdate = true;
        const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true });
        const sprite = new THREE.Sprite(mat);
        sprite.scale.set(4, 1, 1);
        return sprite;
    },

    updateHPSprite: function(id, hp) {
        id = String(id);
        this.remoteHpValues[id] = hp;
        let rhp = this.remoteHPs[id];
        if (rhp && rhp.sprite) {
            rhp.hp = hp;
            const canvas = rhp.sprite.material.map.image;
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            
            let hearts = '';
            for(let i=0; i<this.maxHp; i++) {
                if(i < hp) hearts += '❤️';
                else hearts += '🖤';
            }
            ctx.fillText(hearts, 128, 32);
            rhp.sprite.material.map.needsUpdate = true;
        }
    },

    handleNetwork: function(data) {
        if (data.action === 'sync_hp') {
            this.updateHPSprite(String(data.id), data.hp);
        } else if (data.action === 'bom_finish') {
            // 早期終了の伝播（爆死して観戦中の側もここで終了する）
            const senderId = String(data.userId);
            const mgr = window.MinigameManager;
            const senderKnown = !mgr || !Array.isArray(mgr.resultData) || mgr.resultData.length === 0 ||
                mgr.resultData.some(d => String(d.id) === senderId);
            if (senderKnown && (this.isPlaying || this.isPrepared)) {
                this.finishBattle(data.reason || 'remote_finish', false);
            }
        }
    },

    onRetire: function(userId) {
        const myId = this._myId();
        if (String(userId) === myId) {
            this._retired = true;
            this._retireScoreValue = this.getScoreValue();
            if (window.MinigameManager && window.MinigameManager.resultData) {
                const data = window.MinigameManager.resultData.find(d => String(d.id) === String(userId));
                if (data) {
                    data.isRetired = true;
                    data.scoreValue = this.getScoreValue(); 
                    data.scoreText = this.getHeartsString(this.hp); 
                }
            }
            if (this.hpUI) this.hpUI.style.display = 'none';
        }
        
        this.disposeHPSprite(String(userId));
    },

    end: function() {
        console.log("[Bom Battle] Game Ended.");
        this.isPlaying = false;
        this.isPrepared = false;
        this.invincibleTimer = 0;

        if (typeof player !== 'undefined' && player) {
            player.traverse(child => {
                if (child.isMesh) child.visible = true;
            });
        }

        if (window.MinigameManager && window.MinigameManager.resultData) {
            let rd = window.MinigameManager.resultData;
            rd.sort((a, b) => b.scoreValue - a.scoreValue);
            
            let currentRank = 1;
            for (let i = 0; i < rd.length; i++) {
                if (i > 0 && rd[i].scoreValue < rd[i-1].scoreValue) {
                    currentRank = i + 1;
                }
                rd[i].rank = currentRank;
            }
        }

        if (this.hpUI) {
            this.hpUI.remove();
            this.hpUI = null;
        }

        for (let id in this.remoteHPs) {
            this.disposeHPSprite(id);
        }
        this.remoteHPs = {};
        this.remoteHpValues = {};

        if (window.ItemSystem && this._origMaxItems !== null) {
            window.ItemSystem.maxItems = this._origMaxItems;
            this._origMaxItems = null;
        }

        if (this.originalPlaceFieldItem) {
            if (window.ItemSystem) window.ItemSystem.placeFieldItem = this.originalPlaceFieldItem;
            this.originalPlaceFieldItem = null;
        }
    },

    createUI: function() {
        this.hpUI = document.createElement('div');
        this.hpUI.id = 'bom-battle-ui';
        
        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 
        
        this.hpUI.style.cssText = `position: absolute; left: 10px; top: ${topExclusionHeight + 15}px; background: rgba(0,0,0,0.6); border: 2px solid #ff4444; border-radius: 12px; padding: 5px 10px; color: white; font-size: 20px; font-family: monospace; z-index: 100; box-shadow: 0 4px 10px rgba(0,0,0,0.5); pointer-events: none; display: flex; align-items: center; gap: 5px;`;
        
        const uiLayer = document.getElementById('ui-layer');
        if (uiLayer) uiLayer.appendChild(this.hpUI);
        
        this.updateHPUI();
    },

    updateHPUI: function() {
        if (!this.hpUI) return;
        this.hpUI.innerHTML = this.getHeartsString(this.hp);
    }
};
