
// =====================================
// [merged] globals.js
// =====================================
// =====================================
// globals.js
// グローバル変数と定数の定義
// =====================================

// Three.js関連
let scene, camera, renderer, player, clock;

// マップ設定
const blockSize = 4.0;
const gridW = 32, gridD = 32;
const mapData = [];

// プレイヤー・物理設定
const playerRadius = 1.2;
const moveSpeed = 16.0;
const jumpHeight = blockSize * 1.5; 
const gravity = -60.0;
const jumpPower = Math.sqrt(2 * Math.abs(gravity) * jumpHeight); 
const stepHeight = 0.5; // 歩いて登れる段差

// 入力ステート (Three.jsはloaderで先に読み込み済み)
const moveVector = new THREE.Vector2(0, 0); 
let joystickTouchId = null;
let startX = 0, startY = 0;
const maxRadius = 60;

// プレイヤー状態
let isJumping = true;
let verticalVelocity = 0;

// カメラ設定
let cameraAngle = 0; 
const cameraDistance = 22;
const cameraHeight = 18;

// DOM要素
let joystickBase, joystickStick, jumpBtn;

// =====================================
// 他ファイル向けアクセサ (A1)
// let 変数は window のプロパティではないため、
// window.verticalVelocity = ... 等の代入は本体に効かない。
// 他ファイルからは必ずこのアクセサ経由で読み書きすること。
// =====================================
window.moveVector = moveVector;
window.setVerticalVelocity = function(v) { verticalVelocity = v; };
window.getVerticalVelocity = function() { return verticalVelocity; };
window.setIsJumping = function(v) { isJumping = !!v; };
window.getIsJumping = function() { return isJumping; };

;

// =====================================
// [merged] ui.js
// =====================================
// =====================================
// ui.js
// 基礎的なUI要素（移動、ジャンプ、チャット等）を生成
// ★▼ボタンでのリサイズ対応と、最小高さ制限の解除(50pxまで縮小可能に)
// =====================================

function initUI() {
    if (document.getElementById('ui-layer')) return; // 二重初期化防止
    const style = document.createElement('style');
    style.innerHTML = `
        #ui-layer { position: absolute; top: 0; left: 0; width: 100%; height: 100%; pointer-events: none; }
        
        #joystick-base {
            position: absolute; width: 120px; height: 120px; border: 3px solid rgba(255, 255, 255, 0.6);
            border-radius: 50%; background: radial-gradient(circle, rgba(255,255,255,0.1) 0%, rgba(0,0,0,0.3) 100%);
            transform: translate(-50%, -50%); display: none; box-shadow: 0 4px 10px rgba(0,0,0,0.3); pointer-events: none;
        }
        #joystick-stick {
            position: absolute; width: 60px; height: 60px; background: rgba(255, 255, 255, 0.9);
            border-radius: 50%; top: 50%; left: 50%; transform: translate(-50%, -50%); box-shadow: 0 4px 8px rgba(0,0,0,0.4);
        }
        
        #jump-btn {
            position: absolute; bottom: 10px; right: 15px; width: 80px; height: 80px;
            background: rgba(255, 255, 255, 0.5); border: 3px solid rgba(255, 255, 255, 0.8); border-radius: 50%;
            color: #333; font-weight: bold; font-family: sans-serif; font-size: 14px; box-shadow: 0 4px 10px rgba(0,0,0,0.3);
            pointer-events: auto; cursor: pointer; overflow: hidden;
        }
        #jump-btn-normal { width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; }
        #jump-btn-normal:active { background: rgba(255, 255, 255, 0.8); transform: scale(0.95); }
        
        #jump-btn-spec { display: none; flex-direction: column; width: 100%; height: 100%; }
        .spec-btn { flex: 1; display: flex; justify-content: center; align-items: center; font-size: 24px; transition: background 0.1s; }
        .spec-btn:active { background: rgba(255, 255, 255, 0.6); }

        #item-slot {
            position: absolute; bottom: 100px; right: 25px; width: 60px; height: 60px;
            background: rgba(0, 0, 0, 0.5); border: 2px solid rgba(255, 255, 255, 0.8); border-radius: 10px;
            display: flex; justify-content: center; align-items: center; font-size: 30px;
            pointer-events: none; box-shadow: 0 4px 10px rgba(0,0,0,0.3);
            transition: transform 0.1s;
        }
        #item-slot.active { pointer-events: auto; cursor: pointer; background: rgba(255, 255, 255, 0.9); }
        #item-slot.active:active { transform: scale(0.9); }
        #item-slot.cooling { pointer-events: none; background: rgba(0, 0, 0, 0.8); }
        .item-timer { position: absolute; font-size: 24px; color: white; font-weight: bold; text-shadow: 1px 1px 2px black; font-family: sans-serif; }

        #bottomUIContainer { position: absolute; left: 10px; bottom: 10px; width: 250px; z-index: 20; display: flex; flex-direction: column; justify-content: flex-end; font-family: sans-serif; pointer-events: none; }
        #floatingLog { width: 100%; height: 120px; pointer-events: none; display: flex; flex-direction: column; justify-content: flex-end; overflow: hidden; margin-bottom: 5px; }
        .log-line { font-size: 13px; line-height: 1.4; color: white; text-shadow: 1px 1px 2px black, -1px -1px 2px black, 1px -1px 2px black, -1px 1px 2px black; font-weight: bold; opacity: 1; transition: opacity 0.5s ease-out; margin-top: 3px; word-wrap: break-word; }
        .log-line.fade-out { opacity: 0; }
        #bottomTabs { display: flex; pointer-events: auto; }
        .bottom-tab-btn { background-color: rgba(40, 40, 40, 0.9); border: 2px solid #555; border-bottom: none; color: #ccc; font-size: 12px; padding: 6px 15px; border-radius: 8px 8px 0 0; cursor: pointer; font-weight: bold; margin-right: -1px; -webkit-tap-highlight-color: transparent; outline: none; }
        .bottom-tab-btn.active { background-color: rgba(20, 20, 20, 0.85); color: #fff; border-color: #777; z-index: 2; }
        
        #bottomContentArea { height: 200px; background-color: rgba(20, 20, 20, 0.85); border: 2px solid #777; border-bottom: none; border-radius: 0 8px 0 0; pointer-events: auto; display: flex; flex-direction: column; overflow: hidden; transition: height 0.3s ease-in-out, border-width 0.3s ease-in-out; }
        .bottom-content { flex: 1; display: none; flex-direction: column; padding: 5px; overflow: hidden; }
        .bottom-content.active { display: flex; }
        #chatLogContent { flex: 1; overflow-y: auto; font-size: 13px; line-height: 1.5; color: #ddd; display: flex; flex-direction: column; }
        .full-log-line { margin-bottom: 4px; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 2px; word-wrap: break-word; }
        #chatInputArea { display: flex; margin-top: 5px; }
        #chatInputArea input { flex: 1; background: rgba(0,0,0,0.5); border: 1px solid #555; color: white; padding: 8px; font-size: 14px; box-sizing: border-box; border-radius: 4px 0 0 4px; outline: none; pointer-events: auto; }
        #chatInputArea button { background: #4CAF50; border: none; color: white; padding: 8px 15px; cursor: pointer; font-size: 14px; font-weight: bold; border-radius: 0 4px 4px 0; pointer-events: auto; }
        #shortcutGrid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; overflow-y: auto; flex: 1; padding-bottom: 5px; }
        .shortcut-btn { background: rgba(0,0,0,0.6); border: 1px solid #666; color: white; padding: 6px; border-radius: 4px; font-size: 12px; cursor: pointer; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: bold; }
        .shortcut-btn:active { background: rgba(80,80,80,0.8); }
        #editShortcutBtn { width: 100%; background: #444; color: white; border: none; padding: 6px; border-radius: 4px; font-size: 12px; cursor: pointer; font-weight: bold; }
    `;
    document.head.appendChild(style);

    const uiLayer = document.createElement('div');
    uiLayer.id = 'ui-layer';

    const joystickBase = document.createElement('div');
    joystickBase.id = 'joystick-base';
    const joystickStick = document.createElement('div');
    joystickStick.id = 'joystick-stick';
    joystickBase.appendChild(joystickStick);
    uiLayer.appendChild(joystickBase);

    const jumpBtn = document.createElement('div');
    jumpBtn.id = 'jump-btn';
    jumpBtn.innerHTML = `
        <div id="jump-btn-normal">JUMP</div>
        <div id="jump-btn-spec">
            <div id="spec-up" class="spec-btn" style="border-bottom: 2px solid rgba(0,0,0,0.2);">🔺</div>
            <div id="spec-down" class="spec-btn">🔻</div>
        </div>
    `;
    uiLayer.appendChild(jumpBtn);

    const normalJump = jumpBtn.querySelector('#jump-btn-normal');
    const specUp = jumpBtn.querySelector('#spec-up');
    const specDown = jumpBtn.querySelector('#spec-down');

    window.specMoveUp = false;
    window.specMoveDown = false;

    const stopPropagation = (e) => e.stopPropagation();
    
    const doSpecUp = (e) => { stopPropagation(e); window.specMoveUp = true; };
    const endSpecUp = (e) => { stopPropagation(e); window.specMoveUp = false; };
    specUp.addEventListener('mousedown', doSpecUp);
    specUp.addEventListener('touchstart', doSpecUp, {passive: false});
    specUp.addEventListener('mouseup', endSpecUp);
    specUp.addEventListener('mouseleave', endSpecUp);
    specUp.addEventListener('touchend', endSpecUp);
    specUp.addEventListener('touchcancel', endSpecUp);

    const doSpecDown = (e) => { stopPropagation(e); window.specMoveDown = true; };
    const endSpecDown = (e) => { stopPropagation(e); window.specMoveDown = false; };
    specDown.addEventListener('mousedown', doSpecDown);
    specDown.addEventListener('touchstart', doSpecDown, {passive: false});
    specDown.addEventListener('mouseup', endSpecDown);
    specDown.addEventListener('mouseleave', endSpecDown);
    specDown.addEventListener('touchend', endSpecDown);
    specDown.addEventListener('touchcancel', endSpecDown);

    window.toggleSpectatorUI = function(isSpec) {
        if (isSpec) {
            normalJump.style.display = 'none';
            jumpBtn.querySelector('#jump-btn-spec').style.display = 'flex';
        } else {
            normalJump.style.display = 'flex';
            jumpBtn.querySelector('#jump-btn-spec').style.display = 'none';
            window.specMoveUp = false;
            window.specMoveDown = false;
        }
    };

    const itemSlot = document.createElement('div');
    itemSlot.id = 'item-slot';
    uiLayer.appendChild(itemSlot);

    const preventTouch = (e) => e.stopPropagation();

    window.cameraSliderValue = 0.5;
    window.isCameraAuto = true; 

    const bottomUI = document.createElement('div');
    bottomUI.id = 'bottomUIContainer';
    bottomUI.innerHTML = `
        <div id="floatingLog"></div>
        <div id="bottomTabs">
            <button class="bottom-tab-btn active" data-target="chat">チャット</button>
            <button class="bottom-tab-btn" data-target="shortcut">ショートカット</button>
            <button class="bottom-tab-btn" id="chatToggleBtn" style="padding: 6px 15px; margin-left: auto; background-color: #333; color: white;">▼</button>
        </div>
        <div id="bottomContentArea">
            <div id="content-chat" class="bottom-content active"><div id="chatLogContent"></div><div id="chatInputArea"><input type="text" id="chatInput" placeholder="発言..." autocomplete="off"><button id="chatSendBtn">送信</button></div></div>
            <div id="content-shortcut" class="bottom-content"><div id="shortcutGrid"></div><button id="editShortcutBtn">編集モード: OFF</button></div>
        </div>
    `;
    bottomUI.addEventListener('touchstart', preventTouch, {passive: false});
    bottomUI.addEventListener('pointerdown', preventTouch);
    bottomUI.addEventListener('mousedown', preventTouch);

    const chatToggleBtn = bottomUI.querySelector('#chatToggleBtn');
    const bottomContentArea = bottomUI.querySelector('#bottomContentArea');
    const chatTabBtn = bottomUI.querySelector('.bottom-tab-btn[data-target="chat"]');
    
    let isChatMinimized = false;
    const DEFAULT_CHAT_HEIGHT = 200;
    let currentChatHeight = DEFAULT_CHAT_HEIGHT;

    function openChat() {
        if (isChatMinimized) {
            isChatMinimized = false;
            chatToggleBtn.innerText = '▼';
        }
        bottomContentArea.style.height = currentChatHeight + 'px';
        bottomContentArea.style.borderWidth = '2px';
    }

    bottomUI.querySelectorAll('.bottom-tab-btn[data-target]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const target = btn.getAttribute('data-target');
            if (target === 'shortcut') {
                currentChatHeight = DEFAULT_CHAT_HEIGHT;
            }
            openChat(); 
            bottomUI.querySelectorAll('.bottom-tab-btn[data-target]').forEach(b => b.classList.remove('active'));
            bottomUI.querySelectorAll('.bottom-content').forEach(c => c.classList.remove('active'));
            btn.classList.add('active');
            document.getElementById('content-' + target).classList.add('active');
        });
    });

    // ★ チャットタブ・▼タブ両対応のドラッグリサイズ処理
    let isDraggingChat = false;
    let dragHasMoved = false; // クリックとドラッグの競合を防ぐフラグ
    let dragStartY = 0;
    let dragStartHeight = 0;

    function onDragStart(e) {
        if (!chatTabBtn.classList.contains('active')) return;

        isDraggingChat = true;
        dragHasMoved = false;
        dragStartY = e.clientY || (e.touches && e.touches[0].clientY);
        
        // 閉じている状態からドラッグ開始した場合は高さを0から計算
        dragStartHeight = isChatMinimized ? 0 : currentChatHeight;
        
        bottomContentArea.style.transition = 'none';
        
        document.addEventListener('mousemove', onDragMove);
        document.addEventListener('mouseup', onDragEnd);
        document.addEventListener('touchmove', onDragMove, {passive: false});
        document.addEventListener('touchend', onDragEnd);
    }

    function onDragMove(e) {
        if (!isDraggingChat) return;
        
        let clientY = e.clientY || (e.touches && e.touches[0].clientY);
        let dy = dragStartY - clientY; 
        
        // 5px以上動かしたらドラッグ操作と判定
        if (Math.abs(dy) > 5) {
            dragHasMoved = true;
            // 閉じている状態から上に引っ張った場合は開く処理を挟む
            if (isChatMinimized && dy > 0) {
                isChatMinimized = false;
                chatToggleBtn.innerText = '▼';
                bottomContentArea.style.borderWidth = '2px';
            }
        }

        if (!dragHasMoved) return;

        e.preventDefault(); 
        
        let newHeight = dragStartHeight + dy;
        
        const minigameBtn = document.getElementById('minigame-btn');
        let maxLimitY = 50; 
        if (minigameBtn) {
            const rect = minigameBtn.getBoundingClientRect();
            maxLimitY = rect.bottom + 10; 
        }
        
        const tabsHeight = document.getElementById('bottomTabs').offsetHeight || 30;
        const maxH = window.innerHeight - 10 - tabsHeight - maxLimitY;
        
        // ★ 最低高さを50pxに変更（デフォルトの200より下げられるように）
        newHeight = Math.max(50, Math.min(newHeight, maxH));
        currentChatHeight = newHeight;
        
        bottomContentArea.style.height = currentChatHeight + 'px';
    }

    function onDragEnd() {
        if (!isDraggingChat) return;
        isDraggingChat = false;
        
        bottomContentArea.style.transition = 'height 0.3s ease-in-out, border-width 0.3s ease-in-out';
        
        document.removeEventListener('mousemove', onDragMove);
        document.removeEventListener('mouseup', onDragEnd);
        document.removeEventListener('touchmove', onDragMove);
        document.removeEventListener('touchend', onDragEnd);

        // クリックイベントで誤爆しないように、少し遅延させてからフラグを降ろす
        setTimeout(() => { dragHasMoved = false; }, 50);
    }

    // チャットタブと▼ボタンの両方にドラッグイベントを登録
    chatTabBtn.addEventListener('mousedown', onDragStart);
    chatTabBtn.addEventListener('touchstart', onDragStart, {passive: false});
    chatToggleBtn.addEventListener('mousedown', onDragStart);
    chatToggleBtn.addEventListener('touchstart', onDragStart, {passive: false});

    // ▼ボタンのクリック（開閉）処理
    chatToggleBtn.addEventListener('click', () => {
        if (dragHasMoved) return; // ドラッグ操作が行われていた場合は開閉をキャンセル
        
        isChatMinimized = !isChatMinimized;
        if (isChatMinimized) {
            bottomContentArea.style.height = '0px';
            bottomContentArea.style.borderWidth = '0px'; 
            chatToggleBtn.innerText = '▲';
        } else {
            // 開く時は前回の高さを復元（ただし低すぎる場合はデフォルトに戻す）
            if (currentChatHeight < 50) currentChatHeight = DEFAULT_CHAT_HEIGHT;
            bottomContentArea.style.height = currentChatHeight + 'px';
            bottomContentArea.style.borderWidth = '2px';
            chatToggleBtn.innerText = '▼';
        }
    });

    uiLayer.appendChild(bottomUI);
    document.body.appendChild(uiLayer);

    if (window.MultiplayerManager && typeof window.MultiplayerManager.initUI === 'function') {
        window.MultiplayerManager.initUI();
    }
    if (window.MinigameUI && typeof window.MinigameUI.initUI === 'function') {
        window.MinigameUI.initUI();
    }
    if (window.HowToPlay && typeof window.HowToPlay.initUI === 'function') {
        window.HowToPlay.initUI();
    }
}

;

// =====================================
// [merged] chat_system.js
// =====================================
// =========================================================
// chat_system.js
// チャット機能、ログ表示、定型文（ショートカット）管理
// ★ショートカット枠を4つ追加し、合計10個に拡張
// =========================================================

window.addLog = function(htmlText, type = 'sys') {
    if (type === 'chat' || type === 'sys') {
        const chatLogContent = document.getElementById('chatLogContent');
        if (chatLogContent) {
            const chatLine = document.createElement('div');
            chatLine.className = `full-log-line log-type-${type}`;
            chatLine.innerHTML = htmlText;
            chatLogContent.appendChild(chatLine);
            // ログの無制限蓄積を防ぐ (古い行から削除)
            while (chatLogContent.children.length > 200) {
                chatLogContent.removeChild(chatLogContent.firstChild);
            }
            chatLogContent.scrollTop = chatLogContent.scrollHeight;
        }
    }

    const chatTabBtn = document.querySelector('.bottom-tab-btn[data-target="chat"]');
    const isChatActive = chatTabBtn && chatTabBtn.classList.contains('active');
    
    // チャットウィンドウが最小化(隠れている)されているか確認
    const bottomContentArea = document.getElementById('bottomContentArea');
    const isMinimized = bottomContentArea && bottomContentArea.style.height === '0px';
    
    // チャットタブが選択されていて、かつ「ウィンドウが開いている」時だけフローティングログをオフにする
    if (isChatActive && !isMinimized) {
        return; 
    }

    const floatingLog = document.getElementById('floatingLog');
    if (!floatingLog) return;
    
    const floatLine = document.createElement('div');
    floatLine.className = `log-line log-type-${type}`;
    floatLine.innerHTML = htmlText;
    floatingLog.appendChild(floatLine);

    const removeFloatLine = () => {
        if(!floatLine.classList.contains('fade-out')) {
            floatLine.classList.add('fade-out');
            setTimeout(() => { if (floatLine.parentNode) floatLine.remove(); }, 500); 
        }
    };
    floatLine.timerId = setTimeout(removeFloatLine, 5000);

    const activeLines = Array.from(floatingLog.children).filter(child => !child.classList.contains('fade-out'));
    if (activeLines.length > 5) {
        const oldest = activeLines[0];
        clearTimeout(oldest.timerId); 
        if(!oldest.classList.contains('fade-out')) {
            oldest.classList.add('fade-out');
            setTimeout(() => { if (oldest.parentNode) oldest.remove(); }, 500);
        }
    }
};

window.sendChatMessage = function(text) {
    if (!text) return;
    
    let myName = 'Player';
    if (window.GameState && window.GameState.userInfo && window.GameState.userInfo.name) {
        myName = window.GameState.userInfo.name;
        // GRAVITY外で選んだアイコンを名前の前に付ける
        if (window.GameState.userInfo.icon) myName = window.GameState.userInfo.icon + ' ' + myName;
    }

    window.addLog(`<span style="color: #00ffff;">${myName}:</span> ${text}`, 'chat');
    
    if (typeof player !== 'undefined' && player && typeof window.showChatBubble === 'function') {
        window.showChatBubble(player, text);
    }
    
    if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
        window.MultiplayerManager.sendData({
            type: 'chat',
            senderName: myName,
            text: text
        });
    }
};

function customPrompt(message, defaultValue, callback) {
    const existing = document.getElementById('custom-prompt-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'custom-prompt-modal';
    overlay.style.cssText = 'position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.7); z-index: 99999; display: flex; justify-content: center; align-items: center; pointer-events: auto;';

    const box = document.createElement('div');
    box.style.cssText = 'background: rgba(30,30,40,0.95); border: 2px solid #ffaa00; padding: 20px; border-radius: 12px; text-align: center; width: 85%; max-width: 300px; box-shadow: 0 10px 30px rgba(0,0,0,0.8);';

    const msg = document.createElement('div');
    msg.innerText = message;
    msg.style.cssText = 'color: white; margin-bottom: 15px; font-weight: bold; font-family: sans-serif; font-size: 15px;';

    const input = document.createElement('input');
    input.type = 'text';
    input.value = defaultValue;
    input.style.cssText = 'width: 100%; box-sizing: border-box; padding: 10px; margin-bottom: 20px; border-radius: 6px; border: 1px solid #555; background: #111; color: white; font-size: 16px; outline: none;';

    const btnContainer = document.createElement('div');
    btnContainer.style.cssText = 'display: flex; justify-content: space-between; gap: 10px;';

    const btnCancel = document.createElement('button');
    btnCancel.innerText = 'キャンセル';
    btnCancel.style.cssText = 'flex: 1; padding: 10px; border: none; border-radius: 6px; background: #555; color: white; font-weight: bold; cursor: pointer; font-size: 14px;';
    btnCancel.onclick = () => { overlay.remove(); callback(null); };

    const btnOk = document.createElement('button');
    btnOk.innerText = '決定';
    btnOk.style.cssText = 'flex: 1; padding: 10px; border: none; border-radius: 6px; background: #ffaa00; color: #000; font-weight: bold; cursor: pointer; font-size: 14px;';
    btnOk.onclick = () => { overlay.remove(); callback(input.value); };

    btnContainer.appendChild(btnCancel);
    btnContainer.appendChild(btnOk);
    
    box.appendChild(msg);
    box.appendChild(input);
    box.appendChild(btnContainer);
    overlay.appendChild(box);

    document.body.appendChild(overlay);
    input.focus();
}

window.initChatSystem = function() {
    if (window.__chatSystemInitDone) return; // 二重初期化でリスナーが重ならないように
    const chatSendBtn = document.getElementById('chatSendBtn');
    const chatInput = document.getElementById('chatInput');
    if (!chatSendBtn || !chatInput) return; // UI生成前なら次回に再試行
    window.__chatSystemInitDone = true;

    if (chatSendBtn && chatInput) {
        chatInput.addEventListener('keypress', function (e) {
            if (e.key === 'Enter') {
                window.sendChatMessage(chatInput.value.trim());
                chatInput.value = '';
            }
        });

        chatSendBtn.addEventListener('click', () => {
            window.sendChatMessage(chatInput.value.trim());
            chatInput.value = '';
        });
    }

    let shortcuts = null;
    
    try {
        let savedData = localStorage.getItem('fallGraShortcuts');
        if (savedData) {
            shortcuts = JSON.parse(savedData);
            if (!Array.isArray(shortcuts)) shortcuts = null;
        }
    } catch (e) {
        console.error("ショートカットデータの読み込みに失敗しました。初期化します。");
        shortcuts = null;
    }
    
    // ★ デフォルトのショートカットを6個から10個に拡張
    if (!shortcuts || shortcuts.length === 0) {
        shortcuts = [
            "こんにちは！", "よろしく！", "ありがとう", "ごめん！", "たすけて！", "お疲れ様！",
            "ナイス！", "どんまい！", "こっちだよ！", "了解！"
        ];
    } else {
        let modified = false;
        for (let i = 0; i < shortcuts.length; i++) {
            if (shortcuts[i] === "上に乗せて！") {
                shortcuts[i] = "たすけて！";
                modified = true;
            }
        }
        // ★ 古いバージョン（6個）のセーブデータが残っていたら、自動的に4つ追加して10個にする
        if (shortcuts.length === 6) {
            shortcuts.push("ナイス！", "どんまい！", "こっちだよ！", "了解！");
            modified = true;
        }
        
        if (modified) {
            localStorage.setItem('fallGraShortcuts', JSON.stringify(shortcuts));
        }
    }

    let isEditMode = false;

    function renderShortcuts() {
        const grid = document.getElementById('shortcutGrid');
        if (!grid) return;
        grid.innerHTML = '';
        
        shortcuts.forEach((text, i) => {
            const btn = document.createElement('button');
            btn.className = 'shortcut-btn';
            btn.innerText = text || '(空)';
            
            if (isEditMode) {
                btn.style.borderColor = '#ffaa00';
                btn.style.color = '#ffaa00';
            }
            
            btn.addEventListener('click', () => {
                if (isEditMode) {
                    customPrompt('ショートカット文を入力してください:', text, (newText) => {
                        if (newText !== null) {
                            shortcuts[i] = newText.trim();
                            localStorage.setItem('fallGraShortcuts', JSON.stringify(shortcuts));
                            renderShortcuts();
                        }
                    });
                } else {
                    if (text) {
                        window.sendChatMessage(text);
                    }
                }
            });
            grid.appendChild(btn);
        });
    }

    const editBtn = document.getElementById('editShortcutBtn');
    if (editBtn) {
        editBtn.addEventListener('click', () => {
            isEditMode = !isEditMode;
            editBtn.innerText = isEditMode ? '編集モード: ON' : '編集モード: OFF';
            editBtn.style.backgroundColor = isEditMode ? '#aa3333' : '#444';
            renderShortcuts();
        });
    }

    renderShortcuts();
    
    if (window.GameState && window.GameState.isHost && window.GameState.currentRoomId && !window.GameState.isLocalMode) {
        // 4桁入室コードはCloudflare接続後に発行され、external_link.js が知らせる。
        // 発行されなかった場合(Cloudflare障害時など)は英字コードを案内する。
        setTimeout(() => {
            if (window.__joinCodeAnnounced) return;
            window.__joinCodeAnnounced = true;
            const roomId = window.GameState.currentRoomId;
            const joinCode = window.__joinCode4 || (window.RoomCode ? window.RoomCode.encode(roomId) : null);
            const codeText = joinCode
                ? `入室コードは「${joinCode}」です。<br>右側のメンバーリストから入室コードをコピーすることが可能です。`
                : `ルームIDは「${roomId}」です。<br>右側のメンバーリストからルームIDをコピーすることが可能です。`;
            window.addLog(`<span style="color:#00ffff; font-size:13px; display:block; padding: 4px; border: 1px solid rgba(0,255,255,0.5); border-radius: 4px; background: rgba(0,255,255,0.1);">新規ルームを作成しました。<br>${codeText}</span>`, 'sys');
        }, 5000);
    }
};

;
