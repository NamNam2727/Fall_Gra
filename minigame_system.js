
// =====================================
// [merged] minigame_sync.js
// =====================================
// =====================================
// minigame_sync.js
// ミニゲームの通信・同期管理（3分割の1/3）
// ★途中入室時の状態同期にtargetEndTimeを追加し、PLAYING時の再現とログ表示を実装
// ★targetStartTime を 3,2,1 演出完了後の「本当の開始時刻(+14秒)」に修正
// ★他プレイヤーのリタイア時や退出時に、名前入りのリタイアログを分かりやすく表示するように修正
// =====================================

window.MinigameManager = window.MinigameManager || {};

Object.assign(window.MinigameManager, {
    state: 'IDLE', // IDLE, PROPOSING, COUNTDOWN, PLAYING, RESULT
    currentProposal: null,
    myVote: null,
    
    proposeEndTime: 0,
    _proposeGraceFor: null,
    targetStartTime: 0, 
    targetEndTime: 0,
    earliestReadyTime: Infinity,
    
    currentPlugin: null,
    resultData: [],

    // ★共通基盤の内部状態（プラグイン読込競合・maxItems復元・リザルト確定の世代管理）
    _savedMaxItems: null,
    _pluginLoadToken: 0,
    _pluginLoadKey: null,
    _pluginLoading: false,
    _pluginInitToken: 0,
    _endGameToken: 0,

    handleNetworkMessage: function(msg) {
        if (msg.type === 'mg_propose') {
            if (typeof this.receiveProposal === 'function') this.receiveProposal(msg.proposal);
        } else if (msg.type === 'mg_vote') {
            if (this.currentProposal && this.currentProposal.votes) {
                this.currentProposal.votes[String(msg.userId)] = msg.vote;
                if (typeof this.checkProposingStatus === 'function') this.checkProposingStatus();
                // 受付終了後の猶予中なら、参加者が揃った時点で待たずに開始する
                if (this.state === 'PROPOSING' && this._proposeGraceFor === this.currentProposal.timestamp &&
                    typeof this.endProposingAndPrepare === 'function') {
                    this.endProposingAndPrepare();
                }
            }
        } else if (msg.type === 'mg_vote_request') {
            // 申請者が受付終了時に投票の再送を求めたら、自分の投票を送り直す。
            // 重いマップ等で投票メッセージの処理が遅れても取りこぼさないため。
            if (this.state === 'PROPOSING' && this.currentProposal &&
                this.currentProposal.timestamp === msg.timestamp &&
                this.myVote !== null && this.myVote !== undefined &&
                window.MultiplayerManager) {
                const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
                window.MultiplayerManager.sendData({ type: 'mg_vote', userId: myId, vote: this.myVote });
            }
        } else if (msg.type === 'mg_cancel') {
            if (typeof this.cancelProposal === 'function') this.cancelProposal(msg.reason);
        } else if (msg.type === 'mg_ready') {
            if (typeof this.receiveReady === 'function') this.receiveReady(msg.timestamp);
        } else if (msg.type === 'mg_sync_state') {
            // ★引数に msg.targetEndTime を追加
            if (typeof this.syncState === 'function') this.syncState(msg.state, msg.targetStartTime, msg.proposal, msg.votes, msg.targetEndTime);
        } else if (msg.type === 'mg_plugin_sync') {
            if (this.currentPlugin && typeof this.currentPlugin.handleNetwork === 'function') {
                this.currentPlugin.handleNetwork(msg.data);
            }
        } else if (msg.type === 'mg_update_score') {
            const data = this.resultData.find(d => String(d.id) === String(msg.userId));
            if (data) {
                // ★A16: リタイア済みのプレイヤーを isRetired:false のスコア同期で復活させない。
                // プラグインの定期スコア同期は常に isRetired:false で送るため、
                // リタイア確定後の false 送信はスコア上書きも含めて無視する。
                if (data.isRetired && !msg.isRetired) return;

                // ★ 他プレイヤーがリタイアしたことを知らせるログを強調して表示
                if (msg.isRetired && !data.isRetired && typeof window.addLog === 'function') {
                    window.addLog(`<span style="color:#ff3300; font-weight:bold;">💀 ${data.name} がリタイアしました。</span>`, 'sys');
                }
                data.scoreValue = msg.scoreValue;
                data.scoreText = msg.scoreText;
                data.statusText = msg.statusText;
                data.isRetired = !!msg.isRetired;
                data.isError = false;

                if (this.state === 'RESULT' || (document.getElementById('mg-result-window') && document.getElementById('mg-result-window').style.display === 'flex')) {
                    // ★A20: リザルト確定後に遅れて届いたスコアでも再ソート・再ランク付けする
                    // （通信エラー -99999 のまま順位が凍結しないように）
                    if (typeof this.sortAndRankResults === 'function') this.sortAndRankResults();
                    if (window.MinigameUI && typeof window.MinigameUI.showResult === 'function') {
                        const gameName = document.getElementById('result-game-name') ? document.getElementById('result-game-name').innerText : "ミニゲーム";
                        window.MinigameUI.showResult(gameName, this.resultData);
                    }
                }
            }
        } else if (msg.type === 'mg_request_score') {
            if (typeof this.replyMyScore === 'function') this.replyMyScore();
        } else if (msg.type === 'mg_reply_score') {
            const data = this.resultData.find(d => String(d.id) === String(msg.userId));
            if (data) {
                data.currentScoreText = msg.currentScoreText;
                data.currentScoreValue = msg.currentScoreValue;
                data.currentStatusText = msg.currentStatusText;
                
                if (!data.isRetired) {
                    const statusEl = document.getElementById('member-score-' + String(msg.userId));
                    if (statusEl) {
                        statusEl.innerText = msg.currentScoreText;
                        statusEl.style.color = '#ffaa00';
                    }
                }
            }
        }
    },

    syncState: function(remoteState, targetStartTime, proposal, remoteVotes, targetEndTime) {
        if (this.state !== 'IDLE' && this.state !== 'PROPOSING') return;

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        // 遅れて届いた同期で自分の投票を消さない。既存の投票記録とマージし、
        // 自分の投票はローカルの myVote を正とする。
        const prevVotes = (this.currentProposal && this.currentProposal.votes) ? this.currentProposal.votes : {};
        const prevMyVote = this.myVote;
        this.currentProposal = proposal;
        if (this.currentProposal) {
            this.currentProposal.votes = Object.assign({}, prevVotes, remoteVotes || this.currentProposal.votes || {});
            if (prevMyVote !== null && prevMyVote !== undefined) {
                this.currentProposal.votes[myId] = prevMyVote;
                this.myVote = prevMyVote;
            }
        }

        if (remoteState === 'PROPOSING') {
            this.state = 'PROPOSING';
            this.proposeEndTime = proposal.timestamp + 60000;
            
            const mgBtn = document.getElementById('minigame-btn');
            if (mgBtn) {
                mgBtn.innerText = 'ゲーム詳細';
                mgBtn.classList.add('detail-mode');
            }
            
            if (prevMyVote !== null && prevMyVote !== undefined) {
                this.myVote = prevMyVote;
            } else if (this.currentProposal.votes && this.currentProposal.votes[myId] === undefined) {
                this.myVote = null;
                if (typeof this.showProposalPopup === 'function') this.showProposalPopup();
            } else if (this.currentProposal.votes) {
                // ★投票済みの場合は myVote にも反映する（未反映だと未投票者扱いになる）
                this.myVote = this.currentProposal.votes[myId] === true;
            }
            if (typeof this.startProposingTimer === 'function') this.startProposingTimer();

        } else if (remoteState === 'COUNTDOWN' || remoteState === 'PLAYING') {
            this.state = remoteState;
            this.myVote = false;
            // ★前ゲームのリザルトが残っていると観戦判定・リタイア判定を誤るためクリアする
            this.resultData = [];
            window._fallPenaltyPending = false;
            // ★A25: プラグインinitでmaxItemsが変わる前に元の値を保存する
            if (typeof this.saveMaxItems === 'function') this.saveMaxItems();
            
            // ★途中入室時の時刻同期
            if (targetStartTime) this.targetStartTime = targetStartTime;
            if (proposal && proposal.settings && proposal.settings.time) {
                const timeLimitSec = parseInt(proposal.settings.time, 10) * 60;
                this.targetEndTime = this.targetStartTime + (timeLimitSec * 1000);
            } else if (targetEndTime) {
                this.targetEndTime = targetEndTime;
            }

            if (typeof this.closeAllViews === 'function') this.closeAllViews();
            if (typeof this.enterSpectatorMode === 'function') this.enterSpectatorMode();
            if (typeof this.loadPlugin === 'function') this.loadPlugin();

            if (remoteState === 'COUNTDOWN' && targetStartTime) {
                if (typeof this.startCountdown === 'function') this.startCountdown(targetStartTime); 
            } else if (remoteState === 'PLAYING') {
                const mgBtn = document.getElementById('minigame-btn');
                if (mgBtn) {
                    mgBtn.innerText = '観戦モード';
                    mgBtn.classList.add('spectator-mode');
                }
                
                // ★途中入室時のログと参加者リスト復元
                if (typeof window.addLog === 'function') {
                    window.addLog('<span style="color:#ffaa00; font-weight:bold;">現在ミニゲームが進行しているため、終了まで観戦モードでお待ちください。</span>', 'sys');
                }
                
                this.resultData = [];
                let allUsers = [];
                
                if (window.GameState && window.GameState.userInfo) {
                    allUsers.push({
                        user_id: String(window.GameState.userInfo.user_id),
                        name: window.GameState.userInfo.name || window.GameState.userInfo.user_name || "Player",
                        portrait: window.GameState.userInfo.portrait || window.GameState.userInfo.portait || "",
                        emojiIcon: window.GameState.userInfo.icon || ""
                    });
                } else {
                    allUsers.push({ user_id: 'local', name: 'Player', portrait: '' });
                }

                if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
                    for (let id in window.MultiplayerManager.otherPlayers) {
                        let op = window.MultiplayerManager.otherPlayers[id];
                        allUsers.push({
                            user_id: String(op.id),
                            name: op.name || "Player",
                            portrait: op.icon || "",
                            emojiIcon: op.emojiIcon || ""
                        });
                    }
                }

                allUsers.forEach(u => {
                    let isParticipating = false;
                    const uidStr = String(u.user_id);
                    if (this.currentProposal && this.currentProposal.votes && this.currentProposal.votes[uidStr] === true) {
                        isParticipating = true;
                    }
                    if (isParticipating) {
                        this.resultData.push({
                            id: uidStr,
                            name: u.name,
                            icon: u.portrait,
                            emojiIcon: u.emojiIcon || "",
                            scoreText: "", 
                            scoreValue: null, 
                            statusText: "", 
                            isRetired: false,
                            isError: false,
                            rank: 0,
                            currentScoreText: "計算中...",
                            currentScoreValue: 0,
                            currentStatusText: ""
                        });
                    }
                });

                const timerUI = document.getElementById('mg-timer-ui');
                if (timerUI) timerUI.style.display = 'block';
            }
        }
    },

    sendMyVote: function(isJoin) {
        if (window.SFX) window.SFX.play('vote');
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        this.myVote = isJoin;
        if (this.currentProposal && this.currentProposal.votes) {
            this.currentProposal.votes[myId] = isJoin;
        }
        
        if (window.MultiplayerManager) {
            window.MultiplayerManager.sendData({ type: 'mg_vote', userId: myId, vote: isJoin });
        }
        if (typeof this.checkProposingStatus === 'function') this.checkProposingStatus();
    },

    receiveReady: function(timestamp) {
        if (this.state === 'IDLE' || this.state === 'RESULT') return; 
        
        if (timestamp < this.earliestReadyTime) {
            this.earliestReadyTime = timestamp;
            if (this.state === 'COUNTDOWN') {
                if (typeof this.calcTargetTimes === 'function') this.calcTargetTimes();
            }
        }
    },

    calcTargetTimes: function() {
        // ★修正: 10秒待機 + 4秒(3,2,1演出) を足した「本当のゲーム開始時刻」を targetStartTime(シード値) にする
        this.targetStartTime = this.earliestReadyTime + 14000;
        
        if (this.currentProposal && this.currentProposal.settings && this.currentProposal.settings.time) {
            const timeLimitSec = parseInt(this.currentProposal.settings.time, 10) * 60;
            this.targetEndTime = this.targetStartTime + (timeLimitSec * 1000);
        }
    }
});


;

// =====================================
// [merged] minigame_flow.js
// =====================================
// =====================================
// minigame_flow.js
// ミニゲームの進行フローとUI遷移管理（3分割の2/3）
// ★通信を使わず、ローカルのMinigameListから説明文を取得して表示
// ★PLAYING状態での途中入室時、プラグインを正しく再現・開始する処理を追加
// ★カウントダウンと3,2,1演出を setInterval から requestAnimationFrame と絶対時間計算に修正し、タイマーのズレを解消
// ★詳細画面・申請ポップアップ画面にアイコンのフォールバック表示(🎮)を追加
// ★【追加】初期地スタートの場合にマップ固有のリスポーン座標を使用するよう修正
// =====================================

window.MinigameManager = window.MinigameManager || {};

Object.assign(window.MinigameManager, {

    init: function() {
        console.log("Minigame Flow Initialized.");
        window.isSpectatorMode = false;
    },

    openListView: function() {
        if (this.state !== 'IDLE') return;
        document.getElementById('mg-list-window').style.display = 'flex';
        if (typeof this.renderList === 'function') this.renderList();
    },

    closeAllViews: function() {
        const els = ['mg-list-window', 'mg-detail-window', 'mg-proposal-popup'];
        els.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = 'none';
        });
    },

    renderList: function() {
        const container = document.getElementById('mg-list-container');
        if (!container) return;
        container.innerHTML = '';
        
        window.MinigameList.forEach(game => {
            const item = document.createElement('div');
            item.className = 'mg-list-item';
            
            const icon = document.createElement('div');
            icon.className = 'mg-list-icon';
            const img = new Image();
            img.onload = () => { icon.style.backgroundImage = `url(${game.icon})`; };
            img.onerror = () => { 
                icon.style.backgroundColor = '#555'; 
                icon.innerText = '🎮'; 
                icon.style.display = 'flex';
                icon.style.justifyContent = 'center';
                icon.style.alignItems = 'center';
                icon.style.fontSize = '30px';
            };
            img.src = game.icon;

            const title = document.createElement('div');
            title.className = 'mg-list-title';
            title.innerText = game.title;

            item.appendChild(icon);
            item.appendChild(title);
            item.onclick = () => {
                if (typeof this.openDetailView === 'function') this.openDetailView(game);
            };
            
            container.appendChild(item);
        });
    },

    openDetailView: function(game) {
        document.getElementById('mg-list-window').style.display = 'none';
        document.getElementById('mg-detail-window').style.display = 'flex';
        
        document.getElementById('mg-detail-title').innerText = game.title;
        document.getElementById('mg-detail-desc').innerText = game.description;
        
        // ★ 変更点: アイコンのフォールバック処理を実装
        const iconEl = document.getElementById('mg-detail-icon');
        iconEl.style.backgroundImage = 'none';
        iconEl.innerText = '';
        iconEl.style.backgroundColor = 'transparent';
        
        const img = new Image();
        img.onload = () => { 
            iconEl.style.backgroundImage = `url(${game.icon})`; 
        };
        img.onerror = () => { 
            iconEl.style.backgroundColor = '#555'; 
            iconEl.innerText = '🎮'; 
        };
        img.src = game.icon;

        if (typeof this.setupToggles === 'function') {
            this.setupToggles('mg-toggle-time', 3);
            this.setupToggles('mg-toggle-item', 1);
            this.setupToggles('mg-toggle-pos', 'current');
        }

        const startBtn = document.getElementById('mg-detail-start-btn');
        startBtn.onclick = () => {
            if (typeof this.proposeGame === 'function') this.proposeGame(game);
        };
    },

    setupToggles: function(containerId, defaultValue) {
        const container = document.getElementById(containerId);
        if (!container) return;
        const btns = container.querySelectorAll('.mg-toggle-btn');
        btns.forEach(btn => {
            btn.classList.remove('active');
            if (btn.dataset.val == defaultValue) btn.classList.add('active');
            btn.onclick = () => {
                btns.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
            };
        });
    },

    getToggleValue: function(containerId) {
        const container = document.getElementById(containerId);
        const activeBtn = container.querySelector('.mg-toggle-btn.active');
        return activeBtn ? activeBtn.dataset.val : null;
    },

    proposeGame: function(game) {
        // プレイ中・申請中など待機中以外からの申請は受け付けない
        // （通常はボタンがリタイア表示になるが、関数側でも防ぐ）
        if (this.state !== 'IDLE') return;
        const time = this.getToggleValue('mg-toggle-time');
        const items = this.getToggleValue('mg-toggle-item');
        const pos = this.getToggleValue('mg-toggle-pos');

        this.closeAllViews();

        const timestamp = Date.now();
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');

        this.currentProposal = {
            gameId: game.id, title: game.title, icon: game.icon, script: game.script, 
            settings: { time, items, pos },
            proposerId: myId,
            timestamp: timestamp,
            votes: { [myId]: true }
        };

        this.state = 'PROPOSING';
        this._proposeGraceFor = null;
        this.myVote = true;
        this.earliestReadyTime = Infinity;
        this.proposeEndTime = timestamp + 60000; 
        
        let totalUsers = 1;
        if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
            totalUsers = Object.keys(window.MultiplayerManager.otherPlayers).filter((id) => !(typeof window.__isExternalPlayerId === 'function' && window.__isExternalPlayerId(id))).length + 1;
        }

        const mgBtn = document.getElementById('minigame-btn');
        if (mgBtn) {
            mgBtn.innerText = 'ゲーム詳細';
            mgBtn.classList.add('detail-mode');
        }

        if (totalUsers === 1) {
            if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ff00;">参加者が1人のため、シングルプレイで開始します！</span>', 'sys');
            if (typeof this.startCountdownPrepare === 'function') this.startCountdownPrepare();
        } else {
            if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ff00;">ゲームを申請しました。他プレイヤーの参加受付中です...</span>', 'sys');
            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({ type: 'mg_propose', proposal: this.currentProposal });
            }
            if (typeof this.startProposingTimer === 'function') this.startProposingTimer();
        }
    },

    receiveProposal: function(proposal) {
        // 同じ申請の再送で投票記録を上書きしない（自分の投票が消えて
        // 「申請者のみ」と誤判定されキャンセルされるのを防ぐ）
        if (this.state === 'PROPOSING' && this.currentProposal && proposal &&
            String(this.currentProposal.proposerId) === String(proposal.proposerId) &&
            this.currentProposal.timestamp === proposal.timestamp &&
            String(this.currentProposal.gameId) === String(proposal.gameId)) {
            return;
        }
        if (this.state !== 'IDLE') {
            if (this.state === 'PROPOSING' && this.currentProposal && proposal.timestamp < this.currentProposal.timestamp) {
                if (typeof this.cancelProposal === 'function') this.cancelProposal("より早く申請された別のゲームが優先されました。");
            } else {
                return;
            }
        }

        this.state = 'PROPOSING';
        this._proposeGraceFor = null;
        this.currentProposal = proposal;
        this.myVote = null;
        this.earliestReadyTime = Infinity;

        this.proposeEndTime = proposal.timestamp + 60000;
        
        const mgBtn = document.getElementById('minigame-btn');
        if (mgBtn) {
            mgBtn.innerText = 'ゲーム詳細';
            mgBtn.classList.add('detail-mode');
        }

        if (window.SFX) window.SFX.play('propose');
        if (typeof this.showProposalPopup === 'function') this.showProposalPopup();
        if (typeof this.startProposingTimer === 'function') this.startProposingTimer();
    },

    cancelProposal: function(reason) {
        if (this.state === 'IDLE') return;
        // ★A17: PLAYING中・COUNTDOWN中のキャンセルでも破綻しないよう、
        // プラグインの後始末（差し替えた関数・UI・地形非表示等の復元）を必ず行う。
        const wasInGame = (this.state === 'PLAYING' || this.state === 'COUNTDOWN');
        this.state = 'IDLE';
        this._proposeGraceFor = null;
        this.currentProposal = null;
        this.myVote = null;
        this.resultData = [];
        window._fallPenaltyPending = false;

        // 読込中のプラグインが後からinitされないよう世代を進める
        this._pluginLoadToken = (this._pluginLoadToken || 0) + 1;
        this._pluginLoadKey = null;
        this._pluginLoading = false;
        if (this.currentPlugin && typeof this.currentPlugin.end === 'function') {
            try { this.currentPlugin.end(); } catch (e) { console.error('Minigame plugin end() failed on cancel:', e); }
        }
        this.currentPlugin = null;

        // ★A25: maxItemsをゲーム前の値に戻す
        if (typeof this.restoreMaxItems === 'function') this.restoreMaxItems();
        if (wasInGame && window.ItemSystem) {
            window.ItemSystem.clearAllItems();
            window.ItemSystem.canPickup = true;
            window.ItemSystem.forceItemType = null;
            window.ItemSystem.isStackable = false;
        }

        this.closeAllViews();
        const overlay = document.getElementById('mg-countdown-overlay');
        if (overlay) overlay.style.display = 'none';
        const timerUI = document.getElementById('mg-timer-ui');
        if (timerUI) timerUI.style.display = 'none';
        const retirePopup = document.getElementById('mg-retire-popup');
        if (retirePopup) retirePopup.style.display = 'none';

        const mgBtn = document.getElementById('minigame-btn');
        if (mgBtn) {
            mgBtn.classList.remove('detail-mode');
            mgBtn.classList.remove('abort-mode');
            mgBtn.classList.remove('spectator-mode');
            mgBtn.innerText = 'ミニゲーム';
        }

        if (typeof window.addLog === 'function') window.addLog(`<span style="color:#ff3300;">${reason}</span>`, 'sys');
        if (typeof this.exitSpectatorMode === 'function') this.exitSpectatorMode();
    },

    showProposalPopup: function() {
        if (!this.currentProposal || this.state !== 'PROPOSING') return;
        const p = this.currentProposal;
        
        const popup = document.getElementById('mg-proposal-popup');
        if (!popup) return;

        document.getElementById('mg-popup-title').innerText = p.title;

        // ★ 変更点: ポップアップのアイコン表示およびフォールバック処理を実装
        const iconEl = document.getElementById('mg-popup-icon');
        if (iconEl) {
            iconEl.style.backgroundImage = 'none';
            iconEl.innerText = '';
            iconEl.style.backgroundColor = 'transparent';
            
            const img = new Image();
            img.onload = () => { 
                iconEl.style.backgroundImage = `url(${p.icon})`; 
            };
            img.onerror = () => { 
                iconEl.style.backgroundColor = '#555'; 
                iconEl.innerText = '🎮'; 
            };
            img.src = p.icon;
        }

        const descEl = document.getElementById('mg-popup-desc');
        if (descEl) {
            const listData = window.MinigameList ? window.MinigameList.find(g => String(g.id) === String(p.gameId)) : null;
            if (listData && listData.description) {
                descEl.innerText = listData.description;
                descEl.style.display = 'block';
            } else {
                descEl.innerText = '';
                descEl.style.display = 'none';
            }
        }

        document.getElementById('mg-popup-rules').innerText = `制限時間: ${p.settings.time}分 | アイテム: ${p.settings.items}個 | 開始: ${p.settings.pos === 'current' ? '現在地' : '初期地'}`;
        
        const btnContainer = document.getElementById('mg-popup-btns-container');
        btnContainer.innerHTML = '';

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        
        if (String(p.proposerId) === myId) {
            const cancelBtn = document.createElement('button');
            cancelBtn.className = 'mg-popup-btn cancel';
            cancelBtn.innerText = '申請を取り下げる';
            cancelBtn.onclick = () => {
                popup.style.display = 'none';
                if (window.MultiplayerManager) window.MultiplayerManager.sendData({ type: 'mg_cancel', reason: '申請者によりゲームの申請が取り下げられました。' });
                this.cancelProposal("ゲームの申請を取り下げました。");
            };
            btnContainer.appendChild(cancelBtn);
        } else {
            const joinBtn = document.createElement('button');
            joinBtn.className = 'mg-popup-btn join';
            joinBtn.innerText = '参加する';
            joinBtn.onclick = () => {
                popup.style.display = 'none';
                if (typeof window.addLog === 'function') window.addLog('参加を表明しました！', 'sys');
                if (typeof this.sendMyVote === 'function') this.sendMyVote(true);
            };
            
            const declineBtn = document.createElement('button');
            declineBtn.className = 'mg-popup-btn decline';
            declineBtn.innerText = '参加しない';
            declineBtn.onclick = () => {
                popup.style.display = 'none';
                if (typeof window.addLog === 'function') window.addLog('不参加（観戦モード）を選択しました。', 'sys');
                if (typeof this.sendMyVote === 'function') this.sendMyVote(false);
            };
            
            btnContainer.appendChild(joinBtn);
            btnContainer.appendChild(declineBtn);
        }

        popup.style.display = 'flex';
    },

    startProposingTimer: function() {
        const overlay = document.getElementById('mg-countdown-overlay');
        const countText = document.getElementById('mg-countdown-text');
        const label = overlay.querySelector('.mg-cd-label');
        
        label.innerText = '参加受付終了まで';
        overlay.style.display = 'flex';

        const updateTimer = () => {
            if (this.state !== 'PROPOSING') {
                return;
            }

            const remain = Math.ceil((this.proposeEndTime - Date.now()) / 1000);
            
            const popTimer = document.getElementById('mg-popup-timer');
            if (popTimer) popTimer.innerText = `残り受付時間: ${Math.max(0, remain)}秒`;

            if (remain > 0) {
                countText.innerText = remain;
                requestAnimationFrame(updateTimer);
            } else {
                if (typeof this.endProposingAndPrepare === 'function') this.endProposingAndPrepare();
            }
        };
        updateTimer();
    },

    checkProposingStatus: function() {
        if (this.state !== 'PROPOSING' || !this.currentProposal) return;

        let totalUsers = 1;
        if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
            totalUsers = Object.keys(window.MultiplayerManager.otherPlayers).filter((id) => !(typeof window.__isExternalPlayerId === 'function' && window.__isExternalPlayerId(id))).length + 1;
        }
        
        const answeredCount = Object.keys(this.currentProposal.votes || {}).length;

        if (answeredCount >= totalUsers) {
            this.proposeEndTime = 0; 
            if (typeof this.endProposingAndPrepare === 'function') this.endProposingAndPrepare();
        }
    },

    endProposingAndPrepare: function() {
        if (this.state !== 'PROPOSING') return; 
        const overlay = document.getElementById('mg-countdown-overlay');
        if (overlay) overlay.style.display = 'none';

        let joinCount = 0;
        let isProposerJoined = false;
        const votes = this.currentProposal.votes || {};
        // 自分の投票が記録から欠けていても myVote を正として数える
        const myIdForCount = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        if (this.myVote === true && votes[myIdForCount] === undefined) votes[myIdForCount] = true;
        
        for (let uid in votes) {
            if (votes[uid] === true) {
                joinCount++;
                if (String(uid) === String(this.currentProposal.proposerId)) isProposerJoined = true;
            }
        }

        let totalUsers = 1;
        if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
            totalUsers = Object.keys(window.MultiplayerManager.otherPlayers).filter((id) => !(typeof window.__isExternalPlayerId === 'function' && window.__isExternalPlayerId(id))).length + 1;
        }

        if (joinCount >= 2 || (joinCount === 1 && isProposerJoined && totalUsers === 1)) {
            this._proposeGraceFor = null;
            if (typeof this.startCountdownPrepare === 'function') this.startCountdownPrepare();
        } else if (this._proposeGraceFor !== this.currentProposal.timestamp) {
            // 投票がまだ届いていないだけの可能性があるため、即キャンセルせず
            // 一度だけ猶予を設ける。重いマップではクライアントの処理が遅れ、
            // 受付終了時点で投票メッセージが未処理のことがある。
            // 特に非申請者が不完全な投票記録で全員へキャンセルを送ると、
            // 申請者側では参加者が揃っていてもゲームが潰れてしまう。
            this._proposeGraceFor = this.currentProposal.timestamp;
            const isProposer = String(this.currentProposal.proposerId) === myIdForCount;
            this.proposeEndTime = Date.now() + (isProposer ? 5000 : 10000);
            if (window.MultiplayerManager) {
                if (isProposer) {
                    window.MultiplayerManager.sendData({ type: 'mg_vote_request', timestamp: this.currentProposal.timestamp });
                } else if (this.myVote !== null && this.myVote !== undefined) {
                    window.MultiplayerManager.sendData({ type: 'mg_vote', userId: myIdForCount, vote: this.myVote });
                }
            }
            if (typeof this.startProposingTimer === 'function') this.startProposingTimer();
        } else {
            this._proposeGraceFor = null;
            const isProposer = String(this.currentProposal.proposerId) === myIdForCount;
            // キャンセルの全体通知は申請者だけが行う。非申請者は自分の画面だけ閉じる
            // （申請者が退出していた場合も、各自の猶予切れで閉じられる）。
            if (isProposer && window.MultiplayerManager) {
                window.MultiplayerManager.sendData({ type: 'mg_cancel', reason: '参加者が集まりませんでした。（申請者のみ）' });
            }
            this.cancelProposal("参加者が集まりませんでした。（申請者のみ）");
        }
    },

    startCountdownPrepare: function() {
        if (this.state === 'COUNTDOWN') return;
        this.state = 'COUNTDOWN';
        this.closeAllViews();

        // ★未投票者は観戦扱い: 受付中に投票しなかった人（myVoteがnull）は
        // 参加者として動けないよう不参加（false）に確定する。
        // 投票記録がある場合はそちらを正とする。
        const myIdForVote = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        if (this.currentProposal && this.currentProposal.votes && this.currentProposal.votes[myIdForVote] !== undefined) {
            this.myVote = this.currentProposal.votes[myIdForVote] === true;
        } else if (this.myVote === null || this.myVote === undefined) {
            this.myVote = false;
            if (this.currentProposal && this.currentProposal.votes) {
                this.currentProposal.votes[myIdForVote] = false;
            }
        }
        this.resultData = [];
        window._fallPenaltyPending = false;
        // ★A25: プラグインinitでmaxItemsが変わる前に元の値を保存する
        if (typeof this.saveMaxItems === 'function') this.saveMaxItems();
        
        const now = Date.now();
        
        if (now < this.earliestReadyTime) {
            this.earliestReadyTime = now;
        }
        
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        if (window.MultiplayerManager) {
            window.MultiplayerManager.sendData({ type: 'mg_ready', userId: myId, timestamp: now });
        }
        
        if (typeof this.calcTargetTimes === 'function') this.calcTargetTimes();
        if (typeof this.startCountdown === 'function') this.startCountdown();
    },

    loadPlugin: function() {
        if (!this.currentProposal || !this.currentProposal.script) return;
        if (!window.loadGameScript) return;

        // ★A19: 読込開始時点の対象ゲームを固定し、前回プラグインを掴んだままにしない。
        // キャンセル・別ゲーム申請・二重呼び出しで古いコールバックが
        // 別ゲームをinitしたり前回プラグインをstartしたりしないよう世代（token）で照合する。
        const gameId = String(this.currentProposal.gameId);
        const script = this.currentProposal.script;
        const settings = this.currentProposal.settings;
        const loadKey = gameId + '@' + (this.currentProposal.timestamp || '');

        // 同じ申請に対する二重読込（syncStateとstartCountdownの両方から呼ばれる等）は1回に絞る
        if (this._pluginLoadKey === loadKey && (this._pluginLoading || this.currentPlugin)) return;

        const token = (this._pluginLoadToken || 0) + 1;
        this._pluginLoadToken = token;
        this._pluginLoadKey = loadKey;
        this._pluginLoading = true;
        this.currentPlugin = null;

        window.loadGameScript(script, () => {
            if (token !== this._pluginLoadToken) return; // キャンセル・別ゲームに差し替わった
            this._pluginLoading = false;
            if (!this.currentProposal || String(this.currentProposal.gameId) !== gameId) return;
            if (this.state !== 'COUNTDOWN' && this.state !== 'PLAYING') return;
            if (!window.MinigamePlugins || !window.MinigamePlugins[gameId]) return;

            const plugin = window.MinigamePlugins[gameId];
            if (this.currentPlugin === plugin && this._pluginInitToken === token) return; // 二重コールバック
            this.currentPlugin = plugin;
            console.log(`Plugin ${gameId} loaded.`);

            // initはこの読込につき1回だけ
            if (this._pluginInitToken !== token && typeof plugin.init === 'function') {
                this._pluginInitToken = token;
                plugin.init(settings);
            }

            // ★PLAYING状態での途中参加時のプラグイン再現と残り時間同期。
            // ただし3,2,1演出中（開始時刻前）はstartGame側の演出完了でstartするため、
            // ここでは開始時刻を過ぎている場合のみstartする（二重start防止）。
            if (this.state === 'PLAYING' && (!this.targetStartTime || Date.now() >= this.targetStartTime)) {
                if (typeof plugin.start === 'function') {
                    plugin.start();
                }
                if (this.targetEndTime > 0) {
                    const actualRemainSec = (this.targetEndTime - Date.now()) / 1000;
                    if (actualRemainSec > 0) {
                        plugin.remainTime = actualRemainSec;
                    }
                }
            }
        });
    },

    startCountdown: function(forcedTargetTime) {
        if (forcedTargetTime) {
            this.targetStartTime = forcedTargetTime;
            this.state = 'COUNTDOWN';
        }
        
        if (typeof this.loadPlugin === 'function') this.loadPlugin();

        const overlay = document.getElementById('mg-countdown-overlay');
        const countText = document.getElementById('mg-countdown-text');
        const label = overlay.querySelector('.mg-cd-label');
        
        label.innerText = 'ゲーム開始まで';
        overlay.style.display = 'flex';
        
        const updateTimer = () => {
            if (this.state !== 'COUNTDOWN') return; 
            
            // ★修正: 本当の開始時刻(targetStartTime)から4秒を引いた時間を、UI上の待機目標とする
            const remainToAnim = this.targetStartTime - 4000 - Date.now();
            const remainSec = Math.ceil(remainToAnim / 1000);
            
            if (remainSec > 0) {
                countText.innerText = remainSec;
                requestAnimationFrame(updateTimer); 
            } else {
                overlay.style.display = 'none';
                if (typeof this.startGame === 'function') this.startGame();
            }
        };
        updateTimer();
    },

    startGame: function() {
        this.state = 'PLAYING';
        
        this.resultData = [];
        let allUsers = [];
        
        if (window.GameState && window.GameState.userInfo) {
            allUsers.push({
                user_id: String(window.GameState.userInfo.user_id),
                name: window.GameState.userInfo.name || window.GameState.userInfo.user_name || "Player",
                portrait: window.GameState.userInfo.portrait || window.GameState.userInfo.portait || "",
                emojiIcon: window.GameState.userInfo.icon || ""
            });
        } else {
            allUsers.push({ user_id: 'local', name: 'Player', portrait: '' });
        }

        if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
            for (let id in window.MultiplayerManager.otherPlayers) {
                let op = window.MultiplayerManager.otherPlayers[id];
                allUsers.push({
                    user_id: String(op.id),
                    name: op.name || "Player",
                    portrait: op.icon || "",
                    emojiIcon: op.emojiIcon || ""
                });
            }
        }

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');

        allUsers.forEach(u => {
            let isParticipating = false;
            const uidStr = String(u.user_id);
            
            if (this.currentProposal && this.currentProposal.votes && this.currentProposal.votes[uidStr] === true) {
                isParticipating = true;
            }
            // ★自分自身は参加表明（myVote===true）した場合のみ参加者。
            // 未投票者（null）は観戦扱いで順位にも入らない。
            if (uidStr === myId && this.myVote === true) {
                isParticipating = true;
            }
            
            if (isParticipating) {
                this.resultData.push({
                    id: uidStr,
                    name: u.name,
                    icon: u.portrait,
                    emojiIcon: u.emojiIcon || "",
                    scoreText: "", 
                    scoreValue: null, 
                    statusText: "", 
                    isRetired: false,
                    isError: false,
                    rank: 0,
                    currentScoreText: "計算中...",
                    currentScoreValue: 0,
                    currentStatusText: ""
                });
            }
        });
        
        const mgBtn = document.getElementById('minigame-btn');
        if (mgBtn) {
            mgBtn.classList.remove('detail-mode');
            mgBtn.classList.add('abort-mode');
            if (this.myVote === true) {
                mgBtn.innerText = 'リタイア';
                mgBtn.classList.remove('spectator-mode');
                // ★A18: 観戦解除は直接代入でなく exitSpectatorMode() 経由
                // （半透明化・UI・他クライアントへの通知まで戻す）
                if (typeof this.exitSpectatorMode === 'function') this.exitSpectatorMode();
            } else {
                mgBtn.innerText = '観戦モード';
                mgBtn.classList.add('spectator-mode');
                if (typeof this.enterSpectatorMode === 'function') this.enterSpectatorMode();
                if (typeof window.addLog === 'function') window.addLog('<span style="color:#aaaaaa;">観戦モードに移行しました。自由に飛び回れます！</span>', 'sys');
            }
        }

        const timerUI = document.getElementById('mg-timer-ui');
        if (timerUI) {
            timerUI.style.display = 'block';
            let initialMinutes = this.currentProposal && this.currentProposal.settings.time ? parseInt(this.currentProposal.settings.time, 10) : 3;
            timerUI.innerText = `${initialMinutes.toString().padStart(2, '0')}:00`;
        }

        if (window.ItemSystem && this.currentProposal) {
            // ★A25: 上書き前に元のmaxItemsを保存（保存済みならそのまま）
            if (typeof this.saveMaxItems === 'function') this.saveMaxItems();
            window.ItemSystem.maxItems = parseInt(this.currentProposal.settings.items, 10);
            window.ItemSystem.clearAllItems();
            window.ItemSystem.canPickup = false;
        }

        if (this.currentProposal && this.currentProposal.settings.pos === 'initial' && !window.isSpectatorMode) {
            if (typeof player !== 'undefined' && player) {
                if (window.MapManager && typeof window.MapManager.respawnPlayer === 'function') {
                    window.MapManager.respawnPlayer();
                } else {
                    player.position.set(0, 20, 0);
                    // ★A1: globals.js の let 変数へはアクセサ経由で代入する
                    if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
                    if (typeof window.setIsJumping === 'function') window.setIsJumping(true);
                }
            }
        }

        const centerMsg = document.createElement('div');
        centerMsg.style.cssText = 'position:fixed; top:50%; left:50%; transform:translate(-50%, -50%); font-size:100px; color:white; font-weight:bold; text-shadow:0 0 20px #ffaa00; z-index:10000; pointer-events:none;';
        document.body.appendChild(centerMsg);

        let isPluginStarted = false;
        
        const updateStartAnim = () => {
            if (this.state !== 'PLAYING') {
                centerMsg.remove();
                return;
            }
            
            const remainToStart = this.targetStartTime - Date.now();
            const sfxCountText = remainToStart > 3000 ? "3" : (remainToStart > 2000 ? "2" : (remainToStart > 1000 ? "1" : null));
            if (sfxCountText && centerMsg.innerText !== sfxCountText) if (window.SFX) window.SFX.play('count');
            
            if (remainToStart > 3000) {
                centerMsg.innerText = "3";
            } else if (remainToStart > 2000) {
                centerMsg.innerText = "2";
            } else if (remainToStart > 1000) {
                centerMsg.innerText = "1";
            } else if (remainToStart > 0) {
                if (centerMsg.innerText !== "START!!") {
                    if (window.SFX) window.SFX.play('start');
                    centerMsg.innerText = "START!!";
                    centerMsg.style.color = "#ffaa00";
                    centerMsg.style.fontSize = "120px";
                }
            } else {
                if (!isPluginStarted) {
                    isPluginStarted = true;
                    centerMsg.remove();
                    if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ff00;">ゲームが開始されました！</span>', 'sys');
                    
                    if (window.ItemSystem) window.ItemSystem.canPickup = true;
                    if (this.currentPlugin && typeof this.currentPlugin.start === 'function') {
                        this.currentPlugin.start();
                    }
                }
                return; // アニメーション終了
            }
            
            requestAnimationFrame(updateStartAnim);
        };
        updateStartAnim();
    }
});



;

// =====================================
// [merged] minigame_core.js
// =====================================
// =====================================
// minigame_core.js
// ミニゲーム本編のメインロジックとリザルト管理（3分割の3/3）
// ★プラグイン側に依存したハードコードを廃止し、汎用インターフェース
//   (getScoreValue, getScoreString等) からスコアを自動取得する賢い形へリファクタリング
// ★自分自身がリタイアした時のログにプレイヤー名を含めるように修正
// =====================================

window.MinigameManager = window.MinigameManager || {};

Object.assign(window.MinigameManager, {

    update: function(delta) {
        if (this.state !== 'PLAYING') return;

        // ★ ラグ検知：毎フレーム、絶対時間(Date.now)と終了時刻から正しい残り時間を算出
        if (this.targetEndTime > 0) {
            const actualRemainSec = (this.targetEndTime - Date.now()) / 1000;
            
            // 時間切れならゲーム終了
            if (actualRemainSec <= 0) {
                if (this.currentPlugin && typeof this.currentPlugin.isPlaying !== 'undefined') {
                    this.currentPlugin.isPlaying = false;
                }
                if (typeof this.endGame === 'function') this.endGame();
                return;
            }

            // プラグインの管理するタイマーと実際の時間にズレ（1.0秒以上）があれば強制修復
            if (this.currentPlugin && typeof this.currentPlugin.remainTime !== 'undefined') {
                const diff = Math.abs(this.currentPlugin.remainTime - actualRemainSec);
                if (diff > 1.0) {
                    this.currentPlugin.remainTime = actualRemainSec;
                }
            }
        }

        if (this.currentPlugin && typeof this.currentPlugin.update === 'function') {
            this.currentPlugin.update(delta);
        }
    },

    // ★A22: プラグインからのスコア取得を一本化する。
    // 優先順位: 標準getter（getScoreValue/getScoreString）→ 旧プラグイン用
    // ゲーム別フォールバック → myScoreプロパティ（getterの無いpaint_battle等でも0点にしない）。
    collectPluginScore: function(fallbackStatus) {
        let cVal = 0, cText = "", cStatus = fallbackStatus || "";
        const plugin = this.currentPlugin;
        if (!plugin || !this.currentProposal) {
            return { value: cVal, text: cText, status: cStatus };
        }
        if (typeof plugin.getScoreValue === 'function' && typeof plugin.getScoreString === 'function') {
            cVal = plugin.getScoreValue();
            cText = plugin.getScoreString();
            if (typeof plugin.getStatusString === 'function') cStatus = plugin.getStatusString();
        } else if (this.currentProposal.gameId === 'coin_rush') {
            cVal = typeof plugin.myScore !== 'undefined' ? plugin.myScore : 0;
            cText = `${cVal}枚`;
        } else if (this.currentProposal.gameId === 'bom_battle') {
            cVal = typeof plugin.getScoreValue === 'function' ? plugin.getScoreValue() : 0;
            cText = typeof plugin.getHeartsString === 'function' ? plugin.getHeartsString(plugin.hp) : `${cVal} HP`;
        } else if (this.currentProposal.gameId === 'survival') {
            const survived = Math.floor((Date.now() - (plugin.startTime || this.targetStartTime)) / 1000);
            let m = Math.floor(survived / 60);
            let s = Math.floor(survived % 60);
            cText = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
            cVal = survived;
        } else if (typeof plugin.myScore !== 'undefined') {
            // ★getterの無いプラグイン（paint_battle等）向けフォールバック
            cVal = plugin.myScore;
            cText = `${cVal} pt`;
        } else if (typeof plugin.getScoreValue === 'function') {
            cVal = plugin.getScoreValue();
            cText = `${cVal}`;
        } else if (typeof plugin.getScoreString === 'function') {
            cText = plugin.getScoreString();
        }
        return { value: cVal, text: cText, status: cStatus };
    },

    // ★A20: リザルトのソートとランク割り当て（endGameと遅着スコア受信で共用）
    sortAndRankResults: function() {
        const scoreOf = (d) => (d.scoreValue === null || d.scoreValue === undefined) ? -99999 : d.scoreValue;
        this.resultData.sort((a, b) => {
            if (a.isError && !b.isError) return 1;
            if (!a.isError && b.isError) return -1;
            if (a.isRetired && !b.isRetired) return 1;
            if (!a.isRetired && b.isRetired) return -1;
            return scoreOf(b) - scoreOf(a);
        });
        // ランク割り当て (同スコアなら同順位)
        let currentRank = 1;
        for (let i = 0; i < this.resultData.length; i++) {
            if (i > 0 && scoreOf(this.resultData[i]) < scoreOf(this.resultData[i - 1])) {
                currentRank = i + 1;
            }
            this.resultData[i].rank = currentRank;
        }
    },

    // ★A25: ゲームで変更されるmaxItemsの保存・復元
    saveMaxItems: function() {
        if (window.ItemSystem && (this._savedMaxItems === null || this._savedMaxItems === undefined)) {
            this._savedMaxItems = window.ItemSystem.maxItems;
        }
    },

    restoreMaxItems: function() {
        if (window.ItemSystem && this._savedMaxItems !== null && this._savedMaxItems !== undefined) {
            window.ItemSystem.maxItems = this._savedMaxItems;
        }
        this._savedMaxItems = null;
    },

    confirmRetire: function() {
        // ★A18: カウントダウン中・プレイ中の参加者のみリタイア確認を出す
        if (this.state !== 'COUNTDOWN' && this.state !== 'PLAYING') return;
        if (this.myVote === false) return;
        const popup = document.getElementById('mg-retire-popup');
        if (popup) {
            popup.style.display = 'flex';
            document.getElementById('mg-btn-retire-yes').onclick = () => {
                popup.style.display = 'none';
                this.executeRetire();
            };
            document.getElementById('mg-btn-retire-no').onclick = () => {
                popup.style.display = 'none';
            };
        }
    },

    executeRetire: function() {
        // ★A23: 落下判定。main.js がリスポーン前に window._fallPenaltyPending = true を
        // 立ててから executeRetire を呼ぶ。フラグが立っていれば「落下ペナルティ」であり
        // 本当のリタイアではないため、プラグインの落下フックへ振り分けて終了する。
        // フックは onFallPenalty（新）→ handleFallPenalty（既存プラグイン互換）の順に探す。
        // どちらのフックも無いゲーム（survival / bom_battle等）は落下＝リタイアとして下へ進む。
        const isFall = !!window._fallPenaltyPending;
        window._fallPenaltyPending = false;
        // 開始前（COUNTDOWN）の落下はリスポーン済みなのでリタイア扱いにしない
        if (isFall && this.state === 'COUNTDOWN') return;
        if (isFall && this.state === 'PLAYING' && this.myVote === true && this.currentPlugin) {
            if (typeof this.currentPlugin.onFallPenalty === 'function') {
                this.currentPlugin.onFallPenalty();
                return;
            }
            if (typeof this.currentPlugin.handleFallPenalty === 'function') {
                this.currentPlugin.handleFallPenalty();
                return;
            }
        }

        // ★A18: 状態ガードと二重実行ガード
        if (this.state !== 'COUNTDOWN' && this.state !== 'PLAYING') return;
        if (this.myVote === false) return; // 不参加・観戦・リタイア済み

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const myName = (window.GameState && window.GameState.userInfo) ? (window.GameState.userInfo.user_name || window.GameState.userInfo.name || "Player") : "Player";
        const myData = this.resultData.find(d => String(d.id) === myId);
        if (myData && myData.isRetired) return;

        // ★A18: カウントダウン中のリタイアは「不参加」に確定させる。
        // myVote=false を立てないと startGame で参加者として復活してしまう。
        const wasCountdown = (this.state === 'COUNTDOWN');
        this.myVote = false;
        if (this.currentProposal && this.currentProposal.votes) {
            this.currentProposal.votes[myId] = false;
        }
        if (wasCountdown && window.MultiplayerManager) {
            // 他クライアントの参加者リスト（resultData）からも外れるよう投票を更新する
            window.MultiplayerManager.sendData({ type: 'mg_vote', userId: myId, vote: false });
        }

        if (window.SFX) window.SFX.play('retire');
        // ★ リタイアログに自分の名前を含めて分かりやすく表示
        if (typeof window.addLog === 'function') {
            window.addLog(`<span style="color:#ffaa00; font-weight:bold;">💀 ${myName} がリタイアしました。観戦モードに移行します。</span>`, 'sys');
        }

        // ★A22: onRetire で設定されたペナルティ値を尊重する方針に一本化。
        // onRetire 前後でスコア欄を比較し、プラグインが設定した値はcoreで上書きしない。
        // 設定されなかった場合のみ getter／フォールバックで取得する。
        const before = myData ? {
            value: myData.scoreValue, text: myData.scoreText, status: myData.statusText
        } : null;
        if (this.currentPlugin && typeof this.currentPlugin.onRetire === 'function') {
            this.currentPlugin.onRetire(myId);
        }

        if (myData) {
            myData.isRetired = true;
            const valueSetByPlugin = myData.scoreValue !== before.value;
            const textSetByPlugin = myData.scoreText !== before.text;
            const statusSetByPlugin = myData.statusText !== before.status;

            if (!valueSetByPlugin && !textSetByPlugin) {
                const collected = this.collectPluginScore('リタイア');
                myData.scoreValue = collected.value;
                myData.scoreText = collected.text;
                if (!statusSetByPlugin) {
                    myData.statusText = (collected.status === '生存中' || collected.status === 'プレイ中' || !collected.status)
                        ? 'リタイア' : collected.status;
                }
            } else {
                // ペナルティ値のみ設定され表示テキストが古いままなら「リタイア」表示に揃える
                if (valueSetByPlugin && !textSetByPlugin) myData.scoreText = 'リタイア';
                if (!statusSetByPlugin) myData.statusText = 'リタイア';
            }
            myData.currentScoreValue = myData.scoreValue;
            myData.currentScoreText = myData.scoreText;
            myData.currentStatusText = 'リタイア';

            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({
                    type: 'mg_update_score',
                    userId: myId,
                    scoreValue: myData.scoreValue,
                    scoreText: myData.scoreText,
                    statusText: myData.statusText,
                    isRetired: myData.isRetired
                });
            }
        }

        if (window.ItemSystem) {
            window.ItemSystem.mySlotItem = null;
            window.ItemSystem.stackedCount = 0;
            window.ItemSystem.isFlyMode = false;
            window.ItemSystem.isCoolingDown = false;
            if (window.ItemSystem.slotUI) window.ItemSystem.slotUI.classList.remove('cooling');
            window.ItemSystem.updateSlotUI();
        }

        if (typeof this.enterSpectatorMode === 'function') this.enterSpectatorMode();
    },

    replyMyScore: function() {
        if (this.state !== 'PLAYING') return;
        
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const myData = this.resultData.find(d => String(d.id) === myId);

        let cVal = 0, cText = "", cStatus = "";

        if (myData && myData.isRetired) {
            cVal = myData.scoreValue;
            cText = myData.scoreText;
            cStatus = "リタイア";
        } else if (this.currentPlugin && this.currentProposal) {
            // ★A22: スコア取得は collectPluginScore に一本化
            const fallbackStatus = (this.currentProposal.gameId === 'survival') ? "生存中" : "プレイ中";
            const collected = this.collectPluginScore(fallbackStatus);
            cVal = collected.value;
            cText = collected.text;
            cStatus = collected.status;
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
    },

    enterSpectatorMode: function() {
        if (!window.isSpectatorMode) {
            window.isSpectatorMode = true;
            if (typeof player !== 'undefined' && player) {
                player.traverse((child) => {
                    if (child.isMesh && child.material) {
                        if (Array.isArray(child.material)) {
                            child.material.forEach(m => { m.transparent = true; m.opacity = 0.4; m.needsUpdate = true; });
                        } else {
                            child.material.transparent = true;
                            child.material.opacity = 0.4;
                            child.material.needsUpdate = true;
                        }
                    }
                });
            }
            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({ type: 'mg_spectator', isSpectator: true });
            }
            
            const mgBtn = document.getElementById('minigame-btn');
            if (mgBtn && mgBtn.classList.contains('abort-mode')) {
                mgBtn.innerText = '観戦モード';
                mgBtn.classList.add('spectator-mode');
            }
            if (typeof window.toggleSpectatorUI === 'function') window.toggleSpectatorUI(true);

            if (typeof this.checkAllSpectators === 'function') this.checkAllSpectators();
        }
    },

    exitSpectatorMode: function() {
        if (window.isSpectatorMode) {
            window.isSpectatorMode = false;
            if (typeof player !== 'undefined' && player) {
                player.traverse((child) => {
                    if (child.isMesh && child.material) {
                        if (Array.isArray(child.material)) {
                            child.material.forEach(m => { m.transparent = false; m.opacity = 1; m.needsUpdate = true; });
                        } else {
                            child.material.transparent = false;
                            child.material.opacity = 1;
                            child.material.needsUpdate = true;
                        }
                    }
                });
            }
            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({ type: 'mg_spectator', isSpectator: false });
                if (typeof window.MultiplayerManager.forceSendPos === 'function') {
                    window.MultiplayerManager.forceSendPos();
                }
            }
            
            if (typeof window.toggleSpectatorUI === 'function') window.toggleSpectatorUI(false);
            const mgBtn = document.getElementById('minigame-btn');
            if (mgBtn) mgBtn.classList.remove('spectator-mode');
        }
    },

    checkAllSpectators: function() {
        if (this.state !== 'PLAYING') return;
        // ★A21: 参加者（resultDataにいる人）だけを数える。
        // 不参加・未投票の観戦者が動いていても早期終了を妨げない。
        if (!this.resultData || this.resultData.length === 0) return;

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        let hasAliveParticipant = false;

        for (const data of this.resultData) {
            if (data.isRetired) continue;
            const uidStr = String(data.id);
            if (uidStr === myId) {
                if (!window.isSpectatorMode) hasAliveParticipant = true;
            } else {
                const op = (window.MultiplayerManager && window.MultiplayerManager.otherPlayers)
                    ? window.MultiplayerManager.otherPlayers[uidStr] : null;
                if (!op) {
                    // 退室者はhandlePlayerExitでリタイア扱いになるため、
                    // ここで見つからない参加者は未出現の可能性がある。早期終了しないよう生存扱い。
                    hasAliveParticipant = true;
                } else if (!op.isSpectator) {
                    hasAliveParticipant = true;
                }
            }
            if (hasAliveParticipant) break;
        }

        if (!hasAliveParticipant) {
            if (typeof window.addLog === 'function') {
                window.addLog('<span style="color:#ff3300;">生存者がいなくなりました。ゲームを終了します。</span>', 'sys');
            }
            if (typeof this.endGame === 'function') this.endGame();
        }
    },

    handlePlayerExit: function(userId) {
        const uidStr = String(userId);
        const data = this.resultData.find(d => String(d.id) === uidStr);
        
        if (data && !data.isRetired) {
            data.isRetired = true;
            // ★ 退室したプレイヤーも自動的にリタイア扱いとし、ログを表示
            if (this.state === 'PLAYING' && typeof window.addLog === 'function') {
                window.addLog(`<span style="color:#ff3300; font-weight:bold;">💀 ${data.name} がリタイアしました。(退室)</span>`, 'sys');
            }
        }

        if (this.state === 'PLAYING') {
            if (typeof this.checkAllSpectators === 'function') this.checkAllSpectators();
        } else if (this.state === 'RESULT' && data) {
            // ★A20: リザルト表示中の退室でも順位を付け直す
            if (typeof this.sortAndRankResults === 'function') this.sortAndRankResults();
            if (window.MinigameUI && typeof window.MinigameUI.showResult === 'function') {
                const gameName = document.getElementById('result-game-name') ? document.getElementById('result-game-name').innerText : "ミニゲーム";
                window.MinigameUI.showResult(gameName, this.resultData);
            }
        }
    },

    endGame: function() {
        // ★A21: PLAYING中以外（キャンセル後の古いプラグインタイマー等）からの
        // 終了呼び出しでリザルトを再表示したり状態を壊したりしない
        if (this.state !== 'PLAYING') return;
        this.state = 'RESULT';
        window._fallPenaltyPending = false;
        const endToken = (this._endGameToken || 0) + 1;
        this._endGameToken = endToken;
        
        const timerUI = document.getElementById('mg-timer-ui');
        if (timerUI) timerUI.style.display = 'none';

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const myData = this.resultData.find(d => String(d.id) === myId);
        
        if (myData && !myData.isRetired) {
            if (myData.scoreValue === null) {
                // ★A22: スコア取得は collectPluginScore に一本化
                const gameId = this.currentProposal ? this.currentProposal.gameId : '';
                const collected = this.collectPluginScore(
                    (gameId === 'survival' || gameId === 'bom_battle') ? '生存クリア' : 'タイムアップ');
                myData.scoreValue = collected.value;
                myData.scoreText = collected.text;
                myData.statusText = collected.status;
            }

            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({ 
                    type: 'mg_update_score', 
                    userId: myId, 
                    scoreValue: myData.scoreValue, 
                    scoreText: myData.scoreText,
                    statusText: myData.statusText,
                    isRetired: myData.isRetired
                });
            }
        }

        this.resultData.forEach(d => {
            if (d.scoreValue === null && !d.isRetired) {
                d.isError = true;
                d.scoreValue = -99999; 
            }
        });

        // 読込中のプラグインが後からinitされないよう世代を進める
        this._pluginLoadToken = (this._pluginLoadToken || 0) + 1;
        this._pluginLoadKey = null;
        this._pluginLoading = false;
        if (this.currentPlugin && typeof this.currentPlugin.end === 'function') {
            try { this.currentPlugin.end(); } catch (e) { console.error('Minigame plugin end() failed:', e); }
        }
        this.currentPlugin = null;

        // ★A20: ソート・ランク付けは遅着スコア受信時と共用の処理で行う
        this.sortAndRankResults();

        // UIへ表示
        if (window.MinigameUI && typeof window.MinigameUI.showResult === 'function') {
            window.MinigameUI.showResult(this.currentProposal ? this.currentProposal.title : "ミニゲーム", this.resultData);
        }

        this.currentProposal = null;
        
        const mgBtn = document.getElementById('minigame-btn');
        if (mgBtn) {
            mgBtn.classList.remove('abort-mode');
            mgBtn.classList.remove('spectator-mode');
            mgBtn.classList.remove('detail-mode');
            mgBtn.innerText = 'ミニゲーム';
        }

        if (typeof this.exitSpectatorMode === 'function') this.exitSpectatorMode();
        
        if (window.ItemSystem) {
            window.ItemSystem.clearAllItems();
            window.ItemSystem.canPickup = true;
            window.ItemSystem.forceItemType = null;
            window.ItemSystem.isStackable = false;
        }
        // ★A25: maxItemsをゲーム前の値に戻す
        this.restoreMaxItems();

        // ★A21: 5秒後のIDLE化は、このリザルトのままの場合のみ行う。
        // 間にキャンセルや次の申請が入っていたら状態を上書きしない。
        setTimeout(() => {
            if (this.state === 'RESULT' && this._endGameToken === endToken) {
                this.state = 'IDLE';
            }
        }, 5000);
    }
});


;

// =====================================
// [merged] minigame_ui.js
// =====================================
// =====================================
// minigame_ui.js
// ミニゲーム関連のUI要素（ボタンやウィンドウ）の生成のみを担当
// ★申請ポップアップに説明文(description)を表示する要素を追加
// ★申請ポップアップのタイトル中央寄せ、閉じるボタン追加、アイコン枠のFlexbox対応
// =====================================

window.MinigameUI = {
    initUI: function() {
        const style = document.createElement('style');
        style.innerHTML = `
            #minigame-btn { position: absolute; right: 10px; padding: 8px 16px; background: rgba(255, 150, 0, 0.85); border: 2px solid rgba(255, 255, 255, 0.9); border-radius: 8px; color: #fff; font-weight: bold; font-family: sans-serif; font-size: 14px; box-shadow: 0 4px 10px rgba(0,0,0,0.4); pointer-events: auto; cursor: pointer; text-shadow: 1px 1px 2px rgba(0,0,0,0.5); z-index: 100; display: flex; justify-content: center; align-items: center; transition: all 0.2s; }
            #minigame-btn:active { background: rgba(255, 150, 0, 1.0); transform: scale(0.95); }
            #minigame-btn.abort-mode { background: rgba(220, 50, 50, 0.9) !important; border-color: white !important; }
            #minigame-btn.abort-mode:active { background: rgba(200, 40, 40, 1.0) !important; }
            #minigame-btn.spectator-mode { background: #555 !important; border-color: #777 !important; cursor: default; }
            #minigame-btn.spectator-mode:active { transform: none; }
            #minigame-btn.detail-mode { background: rgba(50, 150, 255, 0.9) !important; }
            #minigame-btn.detail-mode:active { background: rgba(40, 120, 220, 1.0) !important; }

            .mg-window-base { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 90%; max-width: 400px; height: 70%; max-height: 500px; background: rgba(15, 15, 25, 0.95); border: 3px solid #ffaa00; border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,0.8); display: none; flex-direction: column; z-index: 1000; pointer-events: auto; font-family: sans-serif; color: white; }

            #mg-list-container { display: grid; grid-template-columns: repeat(3, 1fr); grid-auto-rows: min-content; align-items: start; gap: 10px; padding: 15px; overflow-y: auto; flex: 1; }
            .mg-list-item { display: flex; flex-direction: column; align-items: center; justify-content: flex-start; cursor: pointer; background: rgba(255,255,255,0.1); padding: 10px; border-radius: 8px; border: 2px solid transparent; height: max-content; }
            .mg-list-item:active { background: rgba(255,255,255,0.2); border-color: #ffaa00; }
            .mg-list-icon { width: 60px; height: 60px; border-radius: 12px; background-size: cover; background-position: center; margin-bottom: 5px; box-shadow: 0 2px 5px rgba(0,0,0,0.5); flex-shrink: 0; }
            .mg-list-title { font-size: 12px; font-weight: bold; text-align: center; line-height: 1.2; word-break: break-word; }

            .mg-detail-content { flex: 1; overflow-y: auto; padding: 15px; display: flex; flex-direction: column; gap: 15px; }
            #mg-detail-icon { width: 100px; height: 100px; margin: 0 auto; border-radius: 16px; background-size: cover; background-position: center; box-shadow: 0 4px 10px rgba(0,0,0,0.5); display: flex; justify-content: center; align-items: center; font-size: 50px; }
            #mg-detail-desc { font-size: 13px; line-height: 1.5; color: #ddd; background: rgba(0,0,0,0.4); padding: 10px; border-radius: 8px; }
            
            .mg-setting-row { display: flex; flex-direction: column; gap: 5px; }
            .mg-setting-label { font-size: 13px; font-weight: bold; color: #aaa; }
            .mg-toggle-group { display: flex; flex-wrap: wrap; gap: 5px; }
            .mg-toggle-btn { flex: 1; min-width: 45px; text-align: center; padding: 8px 5px; background: #333; color: #fff; border: 2px solid #555; border-radius: 6px; font-size: 14px; font-weight: bold; cursor: pointer; }
            .mg-toggle-btn.active { background: #ffaa00; color: #000; border-color: #fff; }
            
            #mg-detail-start-btn { width: 100%; padding: 15px; background: #4CAF50; color: white; font-size: 18px; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; margin-top: auto; box-shadow: 0 4px 10px rgba(0,0,0,0.4); }
            #mg-detail-start-btn:active { transform: scale(0.98); background: #45a049; }

            #mg-proposal-popup { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 85%; max-width: 350px; background: rgba(30, 20, 20, 0.95); border: 4px solid #ff4444; border-radius: 12px; box-shadow: 0 10px 50px rgba(0,0,0,0.9); display: none; flex-direction: column; z-index: 2000; pointer-events: auto; padding: 20px; font-family: sans-serif; text-align: center; }
            .mg-popup-header { color: #ffaa00; font-size: 18px; font-weight: bold; margin-bottom: 10px; }
            #mg-popup-icon { width: 80px; height: 80px; margin: 0 auto 10px auto; border-radius: 12px; background-size: cover; background-position: center; border: 2px solid #fff; display: flex; justify-content: center; align-items: center; font-size: 40px; }
            #mg-popup-title { font-size: 20px; color: white; font-weight: bold; margin-bottom: 5px; }
            #mg-popup-desc { font-size: 12px; color: #aaa; margin-bottom: 10px; line-height: 1.4; word-break: break-all; }
            #mg-popup-rules { font-size: 13px; color: #ccc; background: rgba(0,0,0,0.5); padding: 8px; border-radius: 6px; margin-bottom: 15px; }
            
            .mg-popup-btns { display: flex; gap: 10px; }
            .mg-popup-btn { flex: 1; padding: 12px; font-size: 16px; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; color: white; }
            .mg-popup-btn.join { background: #4CAF50; }
            .mg-popup-btn.decline { background: #f44336; }
            .mg-popup-btn.cancel { background: #555; border: 2px solid #ff4444; }
            .mg-popup-btn:active { transform: scale(0.95); }

            #mg-countdown-overlay { position: absolute; top: 20%; left: 50%; transform: translate(-50%, 0); display: none; flex-direction: column; align-items: center; z-index: 1500; pointer-events: none; font-family: sans-serif; }
            .mg-cd-label { font-size: 24px; color: white; font-weight: bold; text-shadow: 0 2px 4px rgba(0,0,0,0.8); }
            #mg-countdown-text { font-size: 60px; color: #ffaa00; font-weight: bold; text-shadow: 0 4px 10px rgba(0,0,0,0.9); }

            #mg-timer-ui { position: absolute; left: 50%; transform: translateX(-50%); background: rgba(0,0,0,0.6); border: 2px solid #ffaa00; border-radius: 20px; padding: 5px 20px; color: white; font-size: 24px; font-weight: bold; font-family: monospace; display: none; z-index: 100; box-shadow: 0 4px 10px rgba(0,0,0,0.5); pointer-events: none; }
            
            /* リザルト画面 */
            #mg-result-window { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 90%; max-width: 400px; height: 80%; max-height: 600px; background: rgba(20, 20, 30, 0.95); border: 4px solid #ffcc00; border-radius: 16px; box-shadow: 0 10px 50px rgba(0,0,0,0.9); display: none; flex-direction: column; z-index: 2500; pointer-events: auto; font-family: sans-serif; }
            .result-header { padding: 15px; text-align: center; border-bottom: 2px solid rgba(255,255,255,0.2); }
            .result-title { color: #ffcc00; font-size: 24px; font-weight: bold; text-shadow: 0 2px 4px black; margin-bottom: 5px; }
            .result-subtitle { color: #ccc; font-size: 14px; }
            
            #result-list-container { flex: 1; overflow-y: auto; padding: 15px; display: flex; flex-direction: column; gap: 8px; }
            .result-item { display: flex; align-items: center; background: rgba(255,255,255,0.1); border-radius: 8px; padding: 8px; border-left: 4px solid transparent; }
            .result-item.rank-1 { border-color: gold; background: rgba(255, 215, 0, 0.2); }
            .result-item.rank-2 { border-color: silver; }
            .result-item.rank-3 { border-color: #cd7f32; }
            .result-item.retired { opacity: 0.6; background: rgba(255, 0, 0, 0.1); border-color: #ff4444; }
            .result-item.error { opacity: 0.6; background: rgba(100, 100, 100, 0.3); border-color: #888; }
            
            .result-rank { width: 30px; font-size: 18px; font-weight: bold; text-align: center; color: white; margin-right: 10px; }
            .result-icon { width: 40px; height: 40px; border-radius: 50%; background-color: #555; background-size: cover; background-position: center; border: 2px solid rgba(255,255,255,0.5); margin-right: 15px; flex-shrink: 0; display: flex; justify-content: center; align-items: center; font-size: 22px; }
            .result-name { flex: 1; color: white; font-size: 16px; font-weight: bold; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            
            .result-score-container { display: flex; flex-direction: column; align-items: flex-end; margin-left: 10px; min-width: 60px; }
            .result-score { font-size: 16px; font-weight: bold; color: #ffaa00; white-space: nowrap; }
            .result-status { font-size: 11px; font-weight: bold; margin-top: 2px; white-space: nowrap; }
            
            .result-footer { padding: 15px; text-align: center; }
            #btn-close-result { background: #4CAF50; color: white; border: none; padding: 12px 30px; border-radius: 8px; font-size: 16px; font-weight: bold; cursor: pointer; box-shadow: 0 4px 10px rgba(0,0,0,0.3); }
            #btn-close-result:active { transform: scale(0.95); }

            #mg-retire-popup { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 85%; max-width: 300px; background: rgba(30, 20, 20, 0.95); border: 3px solid #ffaa00; border-radius: 12px; box-shadow: 0 10px 50px rgba(0,0,0,0.9); display: none; flex-direction: column; z-index: 3000; pointer-events: auto; padding: 20px; font-family: sans-serif; text-align: center; }
        `;
        document.head.appendChild(style);

        const uiLayer = document.getElementById('ui-layer');
        if (!uiLayer) return;

        const preventTouch = (e) => e.stopPropagation();
        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 

        const timerUI = document.createElement('div');
        timerUI.id = 'mg-timer-ui';
        timerUI.innerText = '03:00';
        timerUI.style.top = (topExclusionHeight + 15) + 'px';
        uiLayer.appendChild(timerUI);

        const minigameBtn = document.createElement('div');
        minigameBtn.id = 'minigame-btn';
        minigameBtn.innerText = 'ミニゲーム';
        minigameBtn.style.top = (topExclusionHeight + 15) + 'px';
        
        let lastMgBtnClick = 0;
        const onMinigameClick = (e) => {
            const now = Date.now();
            if (now - lastMgBtnClick < 500) return; 
            lastMgBtnClick = now;

            if (window.MinigameManager) {
                if (window.MinigameManager.state === 'PLAYING' || window.MinigameManager.state === 'COUNTDOWN') {
                    if (!window.isSpectatorMode) {
                        if (typeof window.MinigameManager.confirmRetire === 'function') window.MinigameManager.confirmRetire(); 
                    }
                } else if (window.MinigameManager.state === 'PROPOSING') {
                    if (typeof window.MinigameManager.showProposalPopup === 'function') window.MinigameManager.showProposalPopup();
                } else {
                    if (typeof window.MinigameManager.openListView === 'function') window.MinigameManager.openListView(); 
                }
            }
        };
        
        minigameBtn.addEventListener('click', onMinigameClick);
        minigameBtn.addEventListener('mousedown', preventTouch);
        minigameBtn.addEventListener('touchstart', (e) => { preventTouch(e); onMinigameClick(e); }, {passive: false});
        uiLayer.appendChild(minigameBtn);

        const mgListWindow = document.createElement('div');
        mgListWindow.id = 'mg-list-window';
        mgListWindow.className = 'mg-window-base';
        mgListWindow.innerHTML = `
            <div class="member-header"><span>ミニゲームを選択</span><button class="member-close-btn" onclick="document.getElementById('mg-list-window').style.display='none'">❌</button></div>
            <div id="mg-list-container"></div>
        `;
        uiLayer.appendChild(mgListWindow);

        const mgDetailWindow = document.createElement('div');
        mgDetailWindow.id = 'mg-detail-window';
        mgDetailWindow.className = 'mg-window-base';
        mgDetailWindow.innerHTML = `
            <div class="member-header">
                <button class="member-close-btn" onclick="document.getElementById('mg-detail-window').style.display='none'; document.getElementById('mg-list-window').style.display='flex';" style="font-size:20px; padding:0 10px;">←</button>
                <span id="mg-detail-title" style="flex:1; text-align:center;">タイトル</span>
                <button class="member-close-btn" onclick="document.getElementById('mg-detail-window').style.display='none'">❌</button>
            </div>
            <div class="mg-detail-content">
                <div id="mg-detail-icon"></div>
                <div id="mg-detail-desc"></div>
                <div class="mg-setting-row"><span class="mg-setting-label">制限時間 (分)</span><div class="mg-toggle-group" id="mg-toggle-time"><div class="mg-toggle-btn" data-val="1">1</div><div class="mg-toggle-btn" data-val="2">2</div><div class="mg-toggle-btn active" data-val="3">3</div><div class="mg-toggle-btn" data-val="4">4</div><div class="mg-toggle-btn" data-val="5">5</div></div></div>
                <div class="mg-setting-row"><span class="mg-setting-label">アイテム数</span><div class="mg-toggle-group" id="mg-toggle-item"><div class="mg-toggle-btn" data-val="0">0</div><div class="mg-toggle-btn active" data-val="1">1</div><div class="mg-toggle-btn" data-val="2">2</div><div class="mg-toggle-btn" data-val="3">3</div></div></div>
                <div class="mg-setting-row"><span class="mg-setting-label">開始位置</span><div class="mg-toggle-group" id="mg-toggle-pos"><div class="mg-toggle-btn active" data-val="current">現在地</div><div class="mg-toggle-btn" data-val="initial">初期地</div></div></div>
                <button id="mg-detail-start-btn">この設定で申請する</button>
            </div>
        `;
        uiLayer.appendChild(mgDetailWindow);

        const mgPopup = document.createElement('div');
        mgPopup.id = 'mg-proposal-popup';
        // ★ 変更点: タイトルの中央寄せ、❌ボタン追加
        mgPopup.innerHTML = `
            <div class="member-header" style="position: relative; display: flex; justify-content: center; align-items: center; margin-bottom: 10px;">
                <div class="mg-popup-header" style="margin: 0; text-align: center; width: 100%;">🎮 ゲーム開始申請 🎮</div>
                <button class="member-close-btn" onclick="document.getElementById('mg-proposal-popup').style.display='none'" style="position: absolute; right: 0;">❌</button>
            </div>
            <div id="mg-popup-icon"></div>
            <div id="mg-popup-title">ゲームタイトル</div>
            <div id="mg-popup-desc"></div>
            <div id="mg-popup-rules">制限時間: 3分 | アイテム: 1個 | 開始: 現在地</div>
            <div class="mg-popup-btns" id="mg-popup-btns-container"></div>
        `;
        uiLayer.appendChild(mgPopup);

        const mgCountdown = document.createElement('div');
        mgCountdown.id = 'mg-countdown-overlay';
        mgCountdown.innerHTML = `<div class="mg-cd-label">ゲーム開始まで</div><div id="mg-countdown-text">10</div>`;
        uiLayer.appendChild(mgCountdown);

        const mgRetirePopup = document.createElement('div');
        mgRetirePopup.id = 'mg-retire-popup';
        mgRetirePopup.innerHTML = `
            <div style="color:#ffaa00; font-size:18px; font-weight:bold; margin-bottom:15px;">リタイア確認</div>
            <div style="margin-bottom:20px; font-size:14px; line-height:1.5; color:white;">このゲームで敗北した扱いになりますが<br>よろしいですか？</div>
            <div style="display:flex; gap:10px;">
                <button id="mg-btn-retire-yes" style="flex:1; padding:12px; background:#f44336; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">はい</button>
                <button id="mg-btn-retire-no" style="flex:1; padding:12px; background:#555; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">いいえ</button>
            </div>
        `;
        uiLayer.appendChild(mgRetirePopup);

        const mgResultWindow = document.createElement('div');
        mgResultWindow.id = 'mg-result-window';
        mgResultWindow.innerHTML = `
            <div class="result-header">
                <div class="result-title">RESULT</div>
                <div class="result-subtitle" id="result-game-name">ミニゲーム</div>
            </div>
            <div id="result-list-container"></div>
            <div class="result-footer">
                <button id="btn-close-result" onclick="document.getElementById('mg-result-window').style.display='none'">閉じる</button>
            </div>
        `;
        uiLayer.appendChild(mgResultWindow);

        [mgListWindow, mgDetailWindow, mgPopup, mgRetirePopup, mgResultWindow].forEach(el => {
            el.addEventListener('mousedown', preventTouch);
            el.addEventListener('touchstart', preventTouch, {passive: false});
        });
    },

    updateTimer: function(timeString) {
        const timerUI = document.getElementById('mg-timer-ui');
        if (timerUI) timerUI.innerText = timeString;
    },

    showResult: function(gameName, dataArray) {
        const win = document.getElementById('mg-result-window');
        const container = document.getElementById('result-list-container');
        document.getElementById('result-game-name').innerText = gameName;
        
        if (!win || !container) return;
        container.innerHTML = '';

        // ★A20: 古いrankを優先すると遅着スコアで順位が直らないため、
        // 常に現在のスコアで並べ替える（rank自体はcore側で付け直される）
        const scoreOf = (d) => (d.scoreValue === null || d.scoreValue === undefined) ? -99999 : d.scoreValue;
        dataArray.sort((a, b) => {
            if (a.isError && !b.isError) return 1;
            if (!a.isError && b.isError) return -1;
            if (a.isRetired && !b.isRetired) return 1;
            if (!a.isRetired && b.isRetired) return -1;
            return scoreOf(b) - scoreOf(a);
        });

        dataArray.forEach(data => {
            const item = document.createElement('div');
            item.className = 'result-item';
            
            if (data.isError) item.classList.add('error');
            else if (data.isRetired) item.classList.add('retired');
            else if (data.rank === 1) item.classList.add('rank-1');
            else if (data.rank === 2) item.classList.add('rank-2');
            else if (data.rank === 3) item.classList.add('rank-3');

            const rankEl = document.createElement('div');
            rankEl.className = 'result-rank';
            if (data.isError || data.isRetired) rankEl.innerText = '-';
            else if (data.rank === 1) rankEl.innerText = '👑';
            else rankEl.innerText = data.rank;

            const iconEl = document.createElement('div');
            iconEl.className = 'result-icon';
            if (data.icon) iconEl.style.backgroundImage = `url(${data.icon})`;
            else if (data.emojiIcon) { iconEl.style.backgroundColor = '#fff3c4'; iconEl.innerText = data.emojiIcon; }
            else iconEl.innerText = '👤';

            const nameEl = document.createElement('div');
            nameEl.className = 'result-name';
            nameEl.innerText = data.name;

            const scoreContainer = document.createElement('div');
            scoreContainer.className = 'result-score-container';

            const scoreEl = document.createElement('div');
            scoreEl.className = 'result-score';
            scoreEl.innerText = data.scoreText || '';
            if (data.isRetired) scoreEl.style.color = '#ffaa00';

            const statusEl = document.createElement('div');
            statusEl.className = 'result-status';
            
            if (data.isError) {
                statusEl.innerText = '通信エラー';
                statusEl.style.color = '#ff4444';
                scoreEl.style.color = '#888';
            } else if (data.isRetired) {
                statusEl.innerText = 'リタイア';
                statusEl.style.color = '#ff4444';
            } else if (data.statusText) {
                statusEl.innerText = data.statusText;
                statusEl.style.color = '#00ff00';
            }

            scoreContainer.appendChild(scoreEl);
            if (statusEl.innerText !== '') {
                scoreContainer.appendChild(statusEl);
            }

            item.appendChild(rankEl);
            item.appendChild(iconEl);
            item.appendChild(nameEl);
            item.appendChild(scoreContainer); 
            
            container.appendChild(item);
        });

        const sfxWasHidden = (win.style.display !== 'flex');
        win.style.display = 'flex';
        if (sfxWasHidden && window.SFX) {
            const sfxMyId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
            const sfxMine = (dataArray || []).find(d => String(d.id) === sfxMyId);
            if (sfxMine && !sfxMine.isRetired && !sfxMine.isError && sfxMine.rank === 1) window.SFX.play('result1');
            else if (sfxMine && !sfxMine.isRetired && !sfxMine.isError && sfxMine.rank === 2) window.SFX.play('result2');
            else if (sfxMine && !sfxMine.isRetired && !sfxMine.isError && sfxMine.rank === 3) window.SFX.play('result3');
            else window.SFX.play('resultOther');
        }
    }
};


;

// =====================================
// [merged] how_to_play.js
// =====================================
// =====================================
// how_to_play.js
// 「あそびかた」ウィンドウの生成、外部JSの動的ロード、
// および3Dデモ画面のレンダリングエンジン
// =====================================

window.HowToPlay = {
    // ★ サブフォルダのパス（ご自身の環境に合わせて変更可能です）
    baseURL: 'https://namnam2727.github.io/Fall_Gra/htp_pages/',
    
    currentPageObj: null,
    pageLoadToken: 0, // 非同期読込の世代トークン（古い読込完了を無効化する）

    demo: {
        scene: null, camera: null, renderer: null,
        player: null, floorTexture: null, floorMesh: null,
        clock: null, reqId: null, isRunning: false,
        container: null, context: null
    },

    initUI: function() {
        const style = document.createElement('style');
        style.innerHTML = `
            #how-to-play-btn { 
                position: absolute; right: 10px; 
                padding: 8px 16px; background: rgba(50, 150, 255, 0.85); 
                border: 2px solid rgba(255, 255, 255, 0.9); border-radius: 8px; 
                color: #fff; font-weight: bold; font-family: sans-serif; font-size: 14px; 
                box-shadow: 0 4px 10px rgba(0,0,0,0.4); pointer-events: auto; cursor: pointer; 
                text-shadow: 1px 1px 2px rgba(0,0,0,0.5); z-index: 100; 
                display: flex; justify-content: center; align-items: center; transition: all 0.2s; 
            }
            #how-to-play-btn:active { background: rgba(50, 150, 255, 1.0); transform: scale(0.95); }

            #htp-window {
                position: absolute; left: 50%; transform: translateX(-50%);
                width: 90%; max-width: 450px;
                background: rgba(15, 15, 25, 0.95); border: 3px solid #3296ff; border-radius: 12px;
                box-shadow: 0 10px 40px rgba(0,0,0,0.8); display: none; flex-direction: column;
                z-index: 2000; pointer-events: auto; font-family: sans-serif; color: white;
            }
            
            .htp-header {
                display: flex; justify-content: space-between; align-items: center;
                padding: 10px 15px; border-bottom: 2px solid rgba(255,255,255,0.2);
                font-size: 16px; font-weight: bold;
            }
            .htp-header-btn {
                background: none; border: none; color: white; font-size: 20px; cursor: pointer; padding: 0 5px; font-weight: bold;
            }
            
            .htp-content {
                flex: 1; overflow-y: auto; padding: 15px; display: flex; flex-direction: column; gap: 10px;
            }

            .htp-menu-btn {
                background: rgba(255,255,255,0.1); border: 2px solid rgba(255,255,255,0.3);
                padding: 15px; border-radius: 8px; color: white; font-size: 16px; font-weight: bold;
                text-align: left; cursor: pointer; transition: 0.2s; display: flex; align-items: center;
            }
            .htp-menu-btn::after { content: "▶"; margin-left: auto; color: #3296ff; font-size: 14px; }
            .htp-menu-btn:active { background: rgba(255,255,255,0.2); border-color: #3296ff; transform: scale(0.98); }
            
            .htp-page { display: none; flex-direction: column; gap: 10px; height: 100%; }
            .htp-page.active { display: flex; }

            /* 外部JSからも利用するデモUI共通クラス */
            .htp-demo-area {
                width: 100%; height: 200px; background: #87CEEB; 
                position: relative; border-radius: 8px; overflow: hidden;
                border: 2px solid #555; box-sizing: border-box; flex-shrink: 0;
            }
            #htp-demo-canvas-container { position: absolute; top: 0; left: 0; width: 100%; height: 100%; }
            
            .htp-demo-jump {
                position: absolute; bottom: 10px; right: 15px; width: 60px; height: 60px;
                background: rgba(255, 255, 255, 0.5); border: 2px solid rgba(255, 255, 255, 0.8); 
                border-radius: 50%; color: #333; font-weight: bold; font-family: sans-serif; font-size: 12px;
                display: flex; justify-content: center; align-items: center;
                box-shadow: 0 2px 5px rgba(0,0,0,0.3); z-index: 10; transition: transform 0.1s, background 0.1s;
            }
            .htp-demo-joystick-base {
                position: absolute; bottom: 10px; left: 15px; width: 70px; height: 70px;
                border: 2px solid rgba(255, 255, 255, 0.6); border-radius: 50%; 
                background: radial-gradient(circle, rgba(255,255,255,0.1) 0%, rgba(0,0,0,0.3) 100%); z-index: 10;
            }
            .htp-demo-joystick-stick {
                position: absolute; top: 50%; left: 50%; width: 34px; height: 34px; 
                background: rgba(255, 255, 255, 0.9); border-radius: 50%; 
                box-shadow: 0 4px 8px rgba(0,0,0,0.4); transform: translate(-50%, -50%); transition: transform 0.1s linear;
            }
            .htp-demo-arrow {
                position: absolute; top: 50%; left: 50%; width: 0; height: 0;
                border-left: 10px solid transparent; border-right: 10px solid transparent;
                border-bottom: 16px solid #ffaa00; margin-left: -10px; margin-top: -16px;
                transform-origin: 50% 100%; filter: drop-shadow(0 2px 2px rgba(0,0,0,0.5));
                opacity: 0; transition: opacity 0.1s, transform 0.1s linear;
            }
            .htp-demo-finger {
                position: absolute; font-size: 30px; pointer-events: none; z-index: 15;
                filter: drop-shadow(2px 4px 2px rgba(0,0,0,0.5)); transform: scale(1.1) translateY(5px); transition: transform 0.1s, opacity 0.2s;
            }

            .htp-desc-area { flex: 1; overflow-y: auto; background: rgba(0,0,0,0.5); border-radius: 8px; padding: 12px; font-size: 14px; line-height: 1.6; }
            .htp-desc-title { color: #3296ff; font-weight: bold; font-size: 16px; margin-bottom: 8px; border-bottom: 1px solid #3296ff; padding-bottom: 5px; }
            .htp-page-footer { display: flex; justify-content: space-between; margin-top: auto; padding-top: 10px; }
            .htp-nav-btn { background: #3296ff; color: white; border: none; padding: 8px 15px; border-radius: 6px; font-weight: bold; cursor: pointer; transition: 0.2s; }
            .htp-nav-btn:active { transform: scale(0.95); }
            .htp-nav-btn.back { background: #555; }
            .htp-temp-text { color: #aaa; text-align: center; margin-top: 20px; font-size: 14px; line-height: 1.5; }
        `;
        document.head.appendChild(style);

        const uiLayer = document.getElementById('ui-layer');
        if (!uiLayer) return;

        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 
        
        const htpBtn = document.createElement('div');
        htpBtn.id = 'how-to-play-btn';
        htpBtn.innerText = 'あそびかた';
        htpBtn.style.top = (topExclusionHeight + 15 + 60) + 'px'; 
        uiLayer.appendChild(htpBtn);

        const htpWindow = document.createElement('div');
        htpWindow.id = 'htp-window';
        htpWindow.style.top = (topExclusionHeight + 15) + 'px';
        htpWindow.style.height = `calc(100% - ${topExclusionHeight + 15 + 20}px)`;
        
        htpWindow.innerHTML = `
            <div class="htp-header">
                <button class="htp-header-btn" id="htp-back-btn" style="visibility: hidden;">←</button>
                <span id="htp-title">あそびかた</span>
                <button class="htp-header-btn" id="htp-close-btn">❌</button>
            </div>
            <div class="htp-content" id="htp-content-area">
                <!-- 目次画面 -->
                <div id="htp-index" class="htp-page active">
                    <button class="htp-menu-btn" data-script="htp_basic.js" data-obj="HTP_Basic" data-title="1. 基本操作">1. 基本操作</button>
                    <button class="htp-menu-btn" data-script="htp_item.js" data-obj="HTP_Item" data-title="2. アイテム">2. アイテム</button>
                    <button class="htp-menu-btn" data-script="htp_minigame.js" data-obj="HTP_Minigame" data-title="3. ミニゲーム">3. ミニゲーム</button>
                    <button class="htp-menu-btn" data-script="htp_communication.js" data-obj="HTP_Communication" data-title="4. コミュニケーション">4. コミュニケーション</button>
                    <!-- ★ 5. このゲームについて を追加 -->
                    <button class="htp-menu-btn" data-script="htp_about.js" data-obj="HTP_About" data-title="5. このゲームについて">5. このゲームについて</button>
                </div>
                <!-- 外部JSが読み込まれてDOMを展開する専用コンテナ -->
                <div id="htp-dynamic-area" class="htp-page"></div>
            </div>
        `;
        uiLayer.appendChild(htpWindow);

        // イベント設定
        const preventTouch = (e) => e.stopPropagation();
        
        htpBtn.addEventListener('mousedown', preventTouch);
        htpBtn.addEventListener('touchstart', preventTouch, {passive: false});
        htpBtn.addEventListener('click', () => {
            htpWindow.style.display = 'flex';
            this.showIndex();
        });

        htpWindow.addEventListener('mousedown', preventTouch);
        htpWindow.addEventListener('touchstart', preventTouch, {passive: false});
        
        document.getElementById('htp-close-btn').addEventListener('click', () => {
            htpWindow.style.display = 'none';
            this.pageLoadToken++; // 読込中のページが後から開かないようにする
            this.stopDemo();
            if (this.currentPageObj && typeof this.currentPageObj.cleanup === 'function') {
                this.currentPageObj.cleanup(this);
            }
            this.currentPageObj = null;
        });
        
        document.getElementById('htp-back-btn').addEventListener('click', () => {
            this.showIndex();
        });
        
        const menuBtns = htpWindow.querySelectorAll('.htp-menu-btn[data-script]');
        menuBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                this.openPage(btn.getAttribute('data-script'), btn.getAttribute('data-obj'), btn.getAttribute('data-title'));
            });
        });

        // 裏側で3D空間だけ生成しておく
        setTimeout(() => { this.initDemo3D(); }, 1000);
        
        window.addEventListener('resize', () => { this.resizeDemo(); });
    },
    
    showIndex: function() {
        this.pageLoadToken++; // 読込中のページが後から開かないようにする
        document.getElementById('htp-title').innerText = 'あそびかた';
        document.getElementById('htp-back-btn').style.visibility = 'hidden';
        
        document.getElementById('htp-dynamic-area').classList.remove('active');
        document.getElementById('htp-index').classList.add('active');
        
        this.stopDemo(); 
        if (this.currentPageObj && typeof this.currentPageObj.cleanup === 'function') {
            this.currentPageObj.cleanup(this);
        }
        this.currentPageObj = null;
    },

    openPage: function(scriptName, objName, title) {
        const token = ++this.pageLoadToken;
        document.getElementById('htp-title').innerText = title;
        document.getElementById('htp-back-btn').style.visibility = 'visible';
        
        document.getElementById('htp-index').classList.remove('active');
        const contentArea = document.getElementById('htp-dynamic-area');
        contentArea.classList.add('active');
        contentArea.innerHTML = '<div class="htp-temp-text">読み込み中...</div>';

        this.stopDemo();
        if (this.currentPageObj && typeof this.currentPageObj.cleanup === 'function') {
            this.currentPageObj.cleanup(this);
        }
        this.currentPageObj = null;

        const loadAndInit = () => {
            if (token !== this.pageLoadToken) return; // 既に別のページ/目次/閉じる操作に移っている
            // デモ初期化前（起動直後など）に開かれたら、その場で初期化する
            if (!this.demo.scene || !this.demo.context || !this.demo.player) {
                this.initDemo3D();
            }
            if ((!this.demo.scene || !this.demo.context || !this.demo.player) && objName !== 'HTP_About') {
                contentArea.innerHTML = '<div class="htp-temp-text">コンテンツの読み込みに失敗しました。</div>';
                return;
            }
            contentArea.innerHTML = '';
            this.currentPageObj = window[objName];
            if (this.currentPageObj && typeof this.currentPageObj.init === 'function') {
                this.currentPageObj.init(contentArea, this);
            } else {
                contentArea.innerHTML = '<div class="htp-temp-text">コンテンツの読み込みに失敗しました。</div>';
            }
        };

        if (window[objName]) {
            loadAndInit(); 
        } else {
            const script = document.createElement('script');
            script.src = this.baseURL + scriptName + '?v=' + Date.now();
            script.onload = loadAndInit;
            script.onerror = () => {
                if (token !== this.pageLoadToken) return;
                contentArea.innerHTML = '<div class="htp-temp-text">スクリプトの読み込みに失敗しました。</div>';
            };
            document.head.appendChild(script);
        }
    },

    initDemo3D: function() {
        if (this.demo.scene && this.demo.context && this.demo.player) return; // 二重初期化防止
        if (typeof THREE === 'undefined') return;

        this.demo.scene = new THREE.Scene();
        this.demo.scene.background = new THREE.Color(0x87CEEB);
        this.demo.scene.fog = new THREE.Fog(0x87CEEB, 5, 40);

        this.demo.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
        this.demo.renderer = new THREE.WebGLRenderer({ antialias: true });
        this.demo.renderer.shadowMap.enabled = true; 
        // ★レンダラーの画質向上（高解像度ディスプレイ対応）
        this.demo.renderer.setPixelRatio(window.devicePixelRatio);

        const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
        this.demo.scene.add(ambientLight);
        
        const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
        dirLight.position.set(20, 40, 20);
        dirLight.castShadow = true;
        const d = 40;
        dirLight.shadow.camera.left = -d;
        dirLight.shadow.camera.right = d;
        dirLight.shadow.camera.top = d;
        dirLight.shadow.camera.bottom = -d;
        dirLight.shadow.mapSize.width = 1024;
        dirLight.shadow.mapSize.height = 1024;
        this.demo.scene.add(dirLight);

        const canvas = document.createElement('canvas');
        canvas.width = 512; canvas.height = 512;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#81C784'; ctx.fillRect(0, 0, 512, 512);
        ctx.fillStyle = '#4CAF50'; 
        ctx.fillRect(0, 0, 256, 256);
        ctx.fillRect(256, 256, 256, 256);
        
        this.demo.floorTexture = new THREE.CanvasTexture(canvas);
        this.demo.floorTexture.wrapS = THREE.RepeatWrapping;
        this.demo.floorTexture.wrapT = THREE.RepeatWrapping;
        this.demo.floorTexture.repeat.set(250, 250); 

        const floorGeo = new THREE.PlaneGeometry(1000, 1000);
        const floorMat = new THREE.MeshStandardMaterial({ map: this.demo.floorTexture, roughness: 0.8 });
        this.demo.floorMesh = new THREE.Mesh(floorGeo, floorMat);
        this.demo.floorMesh.rotation.x = -Math.PI / 2;
        this.demo.floorMesh.receiveShadow = true;
        this.demo.floorMesh.userData.isTerrain = true; 
        this.demo.scene.add(this.demo.floorMesh);

        const pRadius = 1.2;
        this.demo.player = new THREE.Group();
        
        const baseGeo = new THREE.CylinderGeometry(pRadius, pRadius, 0.2, 32);
        const blackMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.7 });
        const baseMesh = new THREE.Mesh(baseGeo, blackMat);
        baseMesh.position.y = 0.1; baseMesh.castShadow = true;
        this.demo.player.add(baseMesh);

        let iconTexture = null;
        if (typeof player !== 'undefined' && player) {
            player.children.forEach(child => {
                if (child.isMesh && Array.isArray(child.material) && child.material.length === 3) {
                    if (child.material[1].map && child.material[1].map.image) {
                        const img = child.material[1].map.image;
                        iconTexture = new THREE.Texture(img);
                        iconTexture.center.set(0.5, 0.5);
                        iconTexture.rotation = -Math.PI / 2;
                        iconTexture.minFilter = THREE.LinearMipmapLinearFilter;
                        iconTexture.magFilter = THREE.LinearFilter;
                        // ★キャラクターテクスチャの画質向上
                        iconTexture.anisotropy = this.demo.renderer.capabilities.getMaxAnisotropy();
                        iconTexture.needsUpdate = true;
                    }
                }
            });
        }
        if (!iconTexture && typeof window.createIconTexture === 'function') {
            iconTexture = window.createIconTexture(window.GameState && window.GameState.userInfo ? window.GameState.userInfo.icon : '');
        }

        const topGeo = new THREE.CylinderGeometry(pRadius, pRadius, 0.2, 32);
        const sideMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.7 });
        const topMat = new THREE.MeshStandardMaterial({ map: iconTexture, roughness: 0.7 });
        const bottomMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.7 });
        const topMesh = new THREE.Mesh(topGeo, [sideMat, topMat, bottomMat]);
        topMesh.position.y = 0.3; topMesh.castShadow = true;
        this.demo.player.add(topMesh);

        let userName = "Player";
        if (window.GameState && window.GameState.userInfo) {
            userName = window.GameState.userInfo.name || window.GameState.userInfo.user_name || "Player";
            if (window.GameState.userInfo.icon) userName = window.GameState.userInfo.icon + ' ' + userName;
        }

        if (typeof window.createNameSprite === 'function') {
            const nameSprite = window.createNameSprite(userName);
            this.demo.player.add(nameSprite);
        }
        
        this.demo.scene.add(this.demo.player);

        this.demo.context = {
            player: this.demo.player, scene: this.demo.scene, camera: this.demo.camera,
            moveVector: new THREE.Vector2(0, 0),
            isJumping: false, verticalVelocity: 0,
            cameraAngle: 0, currentFacingAngle: Math.PI, cameraSliderValue: 0.5,
            isCameraAuto: true, isSpectatorMode: false, isDemo: true,
            cameraDistance: 8, cameraHeight: 5
        };

        this.demo.player.position.set(0, 20, 0);
        this.demo.clock = new THREE.Clock();
    },

    resizeDemo: function() {
        if (this.demo.container && this.demo.camera && this.demo.renderer) {
            const w = this.demo.container.clientWidth;
            const h = this.demo.container.clientHeight;
            if (w > 0 && h > 0) {
                this.demo.camera.aspect = w / h;
                this.demo.camera.updateProjectionMatrix();
                this.demo.renderer.setSize(w, h);
            }
        }
    },

    startDemo: function() {
        if (!this.demo.scene || !this.demo.context || !this.demo.player) this.initDemo3D();
        if (!this.demo.scene || !this.demo.renderer || !this.demo.camera || !this.demo.clock || this.demo.isRunning) return;
        
        const container = document.getElementById('htp-demo-canvas-container');
        if (container) {
            this.demo.container = container;
            container.appendChild(this.demo.renderer.domElement);
            this.resizeDemo();
        }

        this.demo.isRunning = true;
        this.demo.clock.start();
        
        if (typeof window.updateCamera === 'function') {
            window.updateCamera(true, 0.016, this.demo.context);
        }
        this.animateDemo();
    },

    stopDemo: function() {
        this.demo.isRunning = false;
        if (this.demo.reqId) {
            cancelAnimationFrame(this.demo.reqId);
            this.demo.reqId = null;
        }
        if (this.demo.container && this.demo.renderer && this.demo.renderer.domElement.parentNode === this.demo.container) {
            this.demo.container.removeChild(this.demo.renderer.domElement);
        }
        this.demo.container = null;
    },

    animateDemo: function() {
        if (!this.demo.isRunning || !this.demo.scene || !this.demo.player || !this.demo.context || !this.demo.renderer) return;
        this.demo.reqId = requestAnimationFrame(() => this.animateDemo());

        const delta = this.demo.clock.getDelta();
        const time = this.demo.clock.getElapsedTime();

        if (this.currentPageObj && typeof this.currentPageObj.updateScenario === 'function') {
            this.currentPageObj.updateScenario(time, delta, this.demo);
        } else {
            this.demo.context.moveVector.set(0, 0);
        }

        if (typeof window.updatePlayer === 'function') {
            window.updatePlayer(delta, this.demo.context);
        }
        if (typeof window.updateCamera === 'function') {
            window.updateCamera(false, delta, this.demo.context);
        }

        const WARP_UNIT = 20; 
        let warpX = 0, warpZ = 0;
        let px = this.demo.player.position.x;
        let pz = this.demo.player.position.z;
        
        while (px > WARP_UNIT) { px -= WARP_UNIT; warpX -= WARP_UNIT; }
        while (px < -WARP_UNIT) { px += WARP_UNIT; warpX += WARP_UNIT; }
        while (pz > WARP_UNIT) { pz -= WARP_UNIT; warpZ -= WARP_UNIT; }
        while (pz < -WARP_UNIT) { pz += WARP_UNIT; warpZ += WARP_UNIT; }

        if (warpX !== 0 || warpZ !== 0) {
            this.demo.player.position.x += warpX;
            this.demo.player.position.z += warpZ;
            this.demo.camera.position.x += warpX;
            this.demo.camera.position.z += warpZ;
            
            if (this.currentPageObj && typeof this.currentPageObj.onWarp === 'function') {
                this.currentPageObj.onWarp(warpX, warpZ);
            }
        }

        this.demo.renderer.render(this.demo.scene, this.demo.camera);
    }
};


;
