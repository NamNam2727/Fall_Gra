// =====================================
// loader.js
// ゲームに必要な全JSファイルを順番に読み込み、初期化する
// ★ map.js を廃止し、map_list.js と map_manager.js、デフォルトマップデータに入れ替え
// =====================================

(function() {
    const baseURL = 'https://namnam2727.github.io/Fall_Gra/';
    
    // 読み込むスクリプトのリスト
    const coreScripts = [
        'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
        'base.js',                 // globals + ui + chat_system
        'sound.js',                // 効果音 (WebAudio合成)。失敗してもゲームは起動する
        'minigame_list.js',
        'minigame_system.js',      // minigame_sync + flow + core + ui + how_to_play
        'map_list.js',
        'maps/map_default.js',
        'world.js',                // mapGenerator + map_manager + player + input + item_system + item_effects + multiplayer + main
        'external_link.js',        // 入室コードで外部参加するための橋渡し。失敗してもゲームは起動する
        'creative.js',             // クリエイティブモードとオリジナルマップQR。失敗してもゲームは起動する
        'debug_map.js',
        'debug_item.js'
    ];

    let loadedCount = 0;
    let startGameDone = false;

    // 読込に失敗してもゲーム本体は起動できる任意スクリプト。
    // これ以外 (必須) が失敗したら起動を止めてエラー表示する (A13)
    const optionalScripts = ['debug_map.js', 'debug_item.js', 'sound.js', 'external_link.js', 'creative.js'];

    // ==========================================
    // ローディングUIの作成と表示
    // ==========================================
    const loadingScreen = document.createElement('div');
    loadingScreen.id = 'game-loading-screen';
    loadingScreen.style.cssText = "position:fixed; top:0; left:0; width:100%; height:100%; background: url('https://namnam2727.github.io/Fall_Gra/title.PNG') center/cover no-repeat; z-index:999999; display:flex; flex-direction:column; align-items:center; justify-content:center; color:#fff; font-family:sans-serif; transition: opacity 0.5s ease;";
    
    const panel = document.createElement('div');
    panel.style.cssText = 'background: rgba(0, 0, 0, 0.7); border: 1px solid #555; border-radius: 12px; padding: 30px 40px; display: flex; flex-direction: column; align-items: center; width: 80%; max-width: 400px; box-sizing: border-box; box-shadow: 0 4px 15px rgba(0,0,0,0.5);';

    const title = document.createElement('h1');
    title.innerText = "Loading Game...";
    title.style.cssText = 'font-size:32px; margin-bottom:20px; color:#ffaa00; text-shadow:0 0 10px rgba(255,170,0,0.8); margin-top:0; text-align: center;';
    
    const barContainer = document.createElement('div');
    barContainer.style.cssText = 'width:100%; height:12px; background:#333; border-radius:6px; overflow:hidden; margin-bottom:15px; box-shadow:inset 0 2px 4px rgba(0,0,0,0.8); border: 2px solid #555;';
    
    const barFill = document.createElement('div');
    barFill.style.cssText = 'width:0%; height:100%; background:linear-gradient(90deg, #ffaa00, #ffea00); transition: width 0.1s ease-out;';
    
    const progressText = document.createElement('div');
    progressText.style.cssText = 'font-size:15px; color:#ddd; font-weight:bold; font-family: monospace; text-shadow: 1px 1px 2px black; text-align: center;';
    progressText.innerText = `0 / ${coreScripts.length} scripts loaded`;

    barContainer.appendChild(barFill);
    panel.appendChild(title);
    panel.appendChild(barContainer);
    panel.appendChild(progressText);
    loadingScreen.appendChild(panel);
    document.body.appendChild(loadingScreen);

    // エラー表示: innerHTML += は既存DOM (イベントリスナー含む) を壊すため使わない (A13)
    function showLoaderError(message) {
        console.error(message);
        title.innerText = 'Error';
        progressText.innerText = message;
        const errDiv = document.createElement('div');
        errDiv.style.cssText = 'color:#ff6666; font-weight:bold; margin-top:15px; font-size:14px; text-align:center; word-break:break-all;';
        errDiv.textContent = message;
        panel.appendChild(errDiv);
        // ローディング画面は消さずに残す (エラーが見える状態で停止)
        loadingScreen.style.opacity = '1';
    }

    // ==========================================
    // スクリプトの読み込み処理
    // ==========================================
    window.loadGameScript = function(src, callback) {
        const script = document.createElement('script');
        script.type = 'text/javascript';
        
        if (src.startsWith('http')) {
            script.src = src;
        } else {
            script.src = baseURL + src + '?v=' + new Date().getTime(); 
        }
        
        let settled = false;
        script.onload = () => {
            if (settled) return;
            settled = true;
            console.log(`Loaded: ${src}`);
            // callback には成否を渡す。引数を見ない既存の呼び出し側は従来どおり動く
            if (typeof callback === 'function') callback(true);
        };
        script.onerror = () => {
            if (settled) return;
            settled = true;
            console.error(`Failed to load: ${src}`);
            if (typeof callback === 'function') callback(false);
        };
        document.head.appendChild(script);
    };

    function loadNext() {
        if (loadedCount < coreScripts.length) {
            const src = coreScripts[loadedCount];
            window.loadGameScript(src, (success) => {
                if (!success && optionalScripts.indexOf(src) === -1) {
                    // 必須スクリプトの失敗時は続行せず停止して表示する (A13)
                    showLoaderError(`必須スクリプトの読み込みに失敗しました: ${src}。通信環境を確認して再読み込みしてください。`);
                    return;
                }
                if (!success) console.warn(`Optional script failed, continuing: ${src}`);
                loadedCount++;
                const percentage = Math.floor((loadedCount / coreScripts.length) * 100);
                barFill.style.width = percentage + '%';
                progressText.innerText = `${loadedCount} / ${coreScripts.length} scripts loaded`;
                loadNext();
            });
        } else {
            console.log('All core scripts loaded. Initializing game...');
            setTimeout(startGame, 300);
        }
    }

    function startGame() {
        if (startGameDone) return; // 二重初期化防止
        startGameDone = true;
        try {
            const requiredInits = [
                ['animate', typeof window.animate === 'function' ? window.animate : (typeof animate === 'function' ? animate : null)],
                ['initUI', typeof window.initUI === 'function' ? window.initUI : (typeof initUI === 'function' ? initUI : null)],
                ['initChatSystem', typeof window.initChatSystem === 'function' ? window.initChatSystem : (typeof initChatSystem === 'function' ? initChatSystem : null)],
                ['initThreeJS', typeof window.initThreeJS === 'function' ? window.initThreeJS : (typeof initThreeJS === 'function' ? initThreeJS : null)],
                ['setupInputs', typeof window.setupInputs === 'function' ? window.setupInputs : (typeof setupInputs === 'function' ? setupInputs : null)]
            ];
            const missing = requiredInits.filter((entry) => !entry[1]).map((entry) => entry[0]);
            if (missing.length > 0) {
                showLoaderError('Error: 初期化関数が見つかりません: ' + missing.join(', '));
                return;
            }
            const initFuncs = {};
            requiredInits.forEach((entry) => { initFuncs[entry[0]] = entry[1]; });

            initFuncs.initUI();
            if (typeof window.initSoundUI === 'function') window.initSoundUI();
            initFuncs.initChatSystem();
            initFuncs.initThreeJS();
            initFuncs.setupInputs();

            // マップ・アイテム系は setTimeout 頼みにせず、ここで明示的に初期化する (A7)。
            // 順序: ui-layer / item-slot 生成 (initUI) と scene 生成 (initThreeJS) の後。
            if (window.MapManager && typeof window.MapManager.initUI === 'function') {
                window.MapManager.initUI();
            } else {
                console.warn('MapManager.initUI が見つかりません。マップ変更UIは無効です。');
            }
            // アイテム系の初期化入口 (item_system.js が定義。無ければ個別に呼ぶ)
            if (typeof window.initItemSystem === 'function') {
                window.initItemSystem();
            } else {
                if (window.ItemEffects && typeof window.ItemEffects.init === 'function') {
                    window.ItemEffects.init();
                }
                if (window.ItemSystem && typeof window.ItemSystem.init === 'function') {
                    window.ItemSystem.init();
                }
            }

            // 受信メッセージのキュー配送を開始してよい状態になったことを知らせる (A6)。
            // gravity_setup.js 側がこのフラグと window.onMultiplayerMessage の両方を見て配送する
            if (typeof window.initExternalLink === 'function') {
                try { window.initExternalLink(); } catch (e) { console.warn('外部参加の初期化に失敗:', e); }
            }

            if (typeof window.initCreativeMode === 'function') {
                try { window.initCreativeMode(); } catch (e) { console.warn('クリエイティブモードの初期化に失敗:', e); }
            }
            window.__fallGraGameReady = true;

            requestAnimationFrame(initFuncs.animate);
            
            loadingScreen.style.opacity = '0';
            setTimeout(() => {
                if (loadingScreen.parentNode) {
                    loadingScreen.parentNode.removeChild(loadingScreen);
                }
            }, 500);
            
        } catch (e) {
            showLoaderError('起動エラー: ' + (e && e.message ? e.message : String(e)));
        }
    }

    loadNext();
})();


