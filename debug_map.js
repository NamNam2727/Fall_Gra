// =====================================
// debug_map.js
// マップ制作用 リアルタイムデバッグツール
// ※他のJSファイルを一切書き換えずに独立して動作します
//
// 対応マップ形式（ボクセル形式）:
//   window.MapData_<id> = {
//     size: [W, H, D],
//     blocks: [[x, y, z, "full"], [x, y, z, "slope", "east"], ...]
//   }
//   x,z はマス単位（1マス = blockSize = 4）、y,H は半ブロック単位（1単位 = 2ワールド）。
//   full は半ブロック高さ（1単位）。slope は1ブロック高さ（2単位）で、
//   エントリの y が底面、上面は低い側=y・高い側=y+2 まで斜めに上がる。
//   対象は自分のいるセルのひとつ真下のセル（対象 y = 足元セル y - 1）。
//   full ブラシは1ブロック分として対象 y と y+1 に full セルを2つ置き、
//   slope ブラシは対象 y に slope を1つ置く（y+1 も坂道が占める）。
//   erase は対象セルのブロックを消す（slope の上半分でも坂道ごと消える）。
//   dir は8方向: east/west/south/north/northeast/northwest/southeast/southwest
//   （east=+x, west=-x, south=+z, north=-z）。
//
// 操作（デバッグモード中、チャット入力）:
//   /dbg_map          デバッグモードON（浮遊・半透明）
//   /dbg_off          デバッグモードOFF
//   0                 ブラシを削除にする
//   1                 ブラシをフルブロックにする
//   2                 ブラシを坂道（向き自動）にする。置く瞬間に自分が
//                     向いている方角に最も近い8方向が登り方向になる
//   full / slope [向き] / erase   言葉でのブラシ選択も可（slope 向き省略時は
//                     置く瞬間に向いている方向。向きだけの入力 e/ne/東/北東 等でも可）
//   ブラシ装備中にアイテムスロットをタップ（アイテム使用）すると、
//   自分のいるセルのひとつ真下のセルを変更する。
//   export            現状のマップデータを map_<id>.js ファイルとして保存を要求する。
//                     中身はそのまま maps/map_<id>.js として使える新形式JSコードで、
//                     保存したファイルを Muse に渡せば適用できる
//   export copy       旧方式。クリップボードへコピーする（ファイル保存が
//                     使えない環境向けのフォールバック）
//   trim              ブロックのない外周の余白を削る
//   help              操作方法を表示
//   「マップ入出力」ボタンから import/export ウィンドウも使える。
//   import は新形式のほか旧・数字列配列も受け付け、ボクセル形式へ変換する。
// =====================================

(function() {
    let isDebugInit = false;
    // ブラシ: {type:'full'|'slope'|'erase', dir:8方向 or null}
    // slope で dir が null の場合は、置く瞬間に向いている方向を使う
    let currentBrush = { type: 'full', dir: null, code: '1' };
    window._isDebugMapMode = false;

    let origOpenSelector = null;
    let origUseItem = null;
    let origUpdateSlotUI = null;
    let savedSpectatorMode = null; // デバッグ開始前の観戦状態（終了時に復元する）
    let brushEquipped = false;     // ブラシをスロットに入れているか
    let savedCanPickup = true;     // ブラシ装備前の canPickup

    // 坂道の向き（8方向）。east=+x, south=+z
    const DIRS8 = ['east', 'west', 'south', 'north',
                   'northeast', 'northwest', 'southeast', 'southwest'];
    const DIR_VEC = {
        east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1],
        northeast: [1, -1], northwest: [-1, -1], southeast: [1, 1], southwest: [-1, 1]
    };
    const DIR_SHORT = {
        east: 'E', west: 'W', south: 'S', north: 'N',
        northeast: 'NE', northwest: 'NW', southeast: 'SE', southwest: 'SW'
    };
    const DIR_JA = {
        east: '東', west: '西', south: '南', north: '北',
        northeast: '北東', northwest: '北西', southeast: '南東', southwest: '南西'
    };
    const DIR_ARROW = {
        east: '→', west: '←', south: '↓', north: '↑',
        northeast: '↗', northwest: '↖', southeast: '↘', southwest: '↙'
    };
    // チャット数字入力 → ブラシ。0=削除、1=フルブロック、2=坂道（向き自動）のみ。
    // 2 は dir:null で、置く瞬間に向いている方角に最も近い8方向が
    // 登り方向になる（facingDir）。3〜9 の数字ブラシは無い
    // （入力してもブラシは変わらず、案内ログだけ出してチャット送信もしない）。
    // 向きを固定したい場合は言葉で slope 東 / slope northeast 等と指定する。
    const DIGIT_BRUSH = {
        '0': { type: 'erase', dir: null },
        '1': { type: 'full', dir: null },
        '2': { type: 'slope', dir: null } // 向き自動（向いている方角に最も近い8方向）
    };

    const DIR_ALIASES = {
        east: 'east', e: 'east', '東': 'east',
        west: 'west', w: 'west', '西': 'west',
        south: 'south', s: 'south', '南': 'south',
        north: 'north', n: 'north', '北': 'north',
        northeast: 'northeast', ne: 'northeast', '北東': 'northeast',
        northwest: 'northwest', nw: 'northwest', '北西': 'northwest',
        southeast: 'southeast', se: 'southeast', '南東': 'southeast',
        southwest: 'southwest', sw: 'southwest', '南西': 'southwest'
    };

    // ブロックが占める高さ（半ブロック単位）
    function blockHeightOf(b) { return (b && b[3] === 'slope') ? 2 : 1; }

    function initDebugSystem() {
        if (isDebugInit) return;
        isDebugInit = true;

        initDebugMapWindow();
        initDebugCoordUI();    // ★ 座標表示UIの初期化
        hookChatSystem();
        hookMapChangeButton();
        hookSlotUI();

        console.log("[Debug Map] Initialized. Type '/dbg_map' in chat to start.");
    }

    // ==========================================
    // ボクセルマップデータへのアクセス
    // ==========================================
    // window.MapGenerator.rawMapData が {size:[W,H,D], blocks:[...]} のときだけ返す
    function getMapData() {
        const mg = window.MapGenerator;
        const data = mg ? mg.rawMapData : null;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
        if (!Array.isArray(data.blocks)) return null;
        return data;
    }

    // マップ寸法。size 配列を正とし、無ければ MapGenerator.mapSize()、それも無ければ blocks から算出
    function resolveDims(data) {
        if (Array.isArray(data.size) && data.size.length >= 3 &&
            data.size.slice(0, 3).every(v => Number.isInteger(v) && v > 0)) {
            return { W: data.size[0], H: data.size[1], D: data.size[2] };
        }
        const mg = window.MapGenerator;
        if (mg && typeof mg.mapSize === 'function') {
            try {
                const s = mg.mapSize();
                if (s && s.mapW > 0 && s.mapD > 0) {
                    return { W: s.mapW, H: s.mapH > 0 ? s.mapH : 1, D: s.mapD };
                }
            } catch (e) { /* 下の算出にフォールバック */ }
        }
        let W = 1, H = 1, D = 1;
        data.blocks.forEach(b => {
            if (!Array.isArray(b)) return;
            W = Math.max(W, b[0] + 1);
            H = Math.max(H, b[1] + blockHeightOf(b));
            D = Math.max(D, b[2] + 1);
        });
        return { W, H, D };
    }

    function currentMapId() {
        return (window.MapManager && window.MapManager.currentMapId) || 'default';
    }

    // rawMapData と window.MapData_<現在のマップid> の参照を揃える
    function syncMapDataRef() {
        const data = getMapData();
        if (data) window['MapData_' + currentMapId()] = data;
    }

    // (x,y,z) セルちょうどのブロック配列。無ければ null。
    // getBlock は底面一致セルを返す仕様だが、念のため底面が y と一致するものだけを返す。
    function entryAt(x, y, z) {
        const mg = window.MapGenerator;
        if (mg && typeof mg.getBlock === 'function') {
            try {
                const b = mg.getBlock(x, y, z);
                if (Array.isArray(b) && b[0] === x && b[1] === y && b[2] === z) return b;
                // slope の上半分（底面 y-1）も対象にする
                const below = mg.getBlock(x, y - 1, z);
                return (Array.isArray(below) && below[3] === 'slope' &&
                        below[0] === x && below[1] === y - 1 && below[2] === z) ? below : null;
            } catch (e) { /* 下の直接検索にフォールバック */ }
        }
        const data = getMapData();
        if (!data) return null;
        const exact = data.blocks.find(b => Array.isArray(b) && b[0] === x && b[1] === y && b[2] === z);
        if (exact) return exact;
        // slope の上半分（底面 y-1）も対象にする
        const below = data.blocks.find(b => Array.isArray(b) && b[0] === x && b[1] === y - 1 && b[2] === z);
        return (below && below[3] === 'slope') ? below : null;
    }

    // ブロックの設置/削除。type=null で削除。MapGenerator.setBlock があればそれを使う
    function setEntry(x, y, z, type, dir) {
        const mg = window.MapGenerator;
        if (mg && typeof mg.setBlock === 'function') {
            mg.setBlock(x, y, z, type, dir || undefined);
        } else {
            const data = getMapData();
            if (!data) return;
            data.blocks = data.blocks.filter(b => !(Array.isArray(b) && b[0] === x && b[1] === y && b[2] === z));
            if (type) {
                const entry = [x, y, z, type];
                if (type === 'slope' && dir) entry.push(dir);
                data.blocks.push(entry);
            }
        }
        syncMapDataRef();
    }

    // 変更対象セル = 自分のいるセルのひとつ真下。x,z はマス添字、y は半ブロック単位。
    // 足元セル（立っている面の高さのセル）の1つ下を返す。
    function getTargetCell() {
        if (typeof player === 'undefined' || !player || !window.MapGenerator) return null;
        const data = getMapData();
        if (!data) return null;
        const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
        const dims = resolveDims(data);
        return {
            data, bs, W: dims.W, H: dims.H, D: dims.D,
            x: Math.round(player.position.x / bs + dims.W / 2 - 0.5),
            // 足元ちょうど（ブロック上面に立っている）場合はその上面の高さが
            // 自分のいるセル。そのひとつ真下が対象。
            // 浮動小数点の誤差で1つ下にならないよう僅かに足す
            y: Math.floor((player.position.y + 0.01) / (bs / 2)) - 1,
            z: Math.round(player.position.z / bs + dims.D / 2 - 0.5)
        };
    }

    // 向いている方向を8方向に丸める（currentFacingAngle: 0=+z=南、π/2=+x=東）
    function facingDir() {
        const a = typeof window.currentFacingAngle === 'number' ? window.currentFacingAngle : 0;
        const fx = Math.sin(a), fz = Math.cos(a);
        const sector = Math.round(Math.atan2(fz, fx) / (Math.PI / 4));
        const table = ['east', 'southeast', 'south', 'southwest',
                       'west', 'northwest', 'north', 'northeast'];
        return table[((sector % 8) + 8) % 8];
    }

    function brushLabel() {
        const code = currentBrush.code ? `[${currentBrush.code}] ` : '';
        if (currentBrush.type === 'full') return code + 'full（フルブロック）';
        if (currentBrush.type === 'erase') return code + 'erase（削除）';
        return code + (currentBrush.dir
            ? `slope ${DIR_ARROW[currentBrush.dir]}${currentBrush.dir}`
            : 'slope（坂道・向き自動）');
    }

    function addDebugLog(html) {
        if (typeof window.addLog === 'function') window.addLog(html, 'sys');
    }

    // ==========================================
    // 1. デバッグモードのON/OFF切り替えと半透明化
    // ==========================================
    // ミニゲーム側で観戦中かどうか（デバッグ終了時に観戦を解除してしまわないため）
    function isMinigameSpectating() {
        const mg = window.MinigameManager;
        if (!mg || (mg.state !== 'PLAYING' && mg.state !== 'COUNTDOWN')) return false;
        if (mg.myVote === false) return true;
        if (Array.isArray(mg.resultData)) {
            const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
            const myData = mg.resultData.find(d => String(d.id) === myId);
            if (myData && myData.isRetired) return true;
        }
        return false;
    }

    function toggleDebug(isOn) {
        if (isOn === window._isDebugMapMode) return; // 二重ON/OFFで保存状態を上書きしない

        let restoredSpectator = false;
        const wasSpectatorBeforeDebug = !!savedSpectatorMode;
        if (isOn) {
            savedSpectatorMode = !!window.isSpectatorMode;
        } else {
            // 開始前の観戦状態に戻す。ミニゲーム観戦中ならそちらを優先する。
            // ただしデバッグ中に観戦が終了していたら（現在false）それを尊重する
            restoredSpectator = (!!savedSpectatorMode || isMinigameSpectating()) && !!window.isSpectatorMode;
            savedSpectatorMode = null;
        }
        window._isDebugMapMode = isOn;
        window.isSpectatorMode = isOn ? true : restoredSpectator; // 重力と壁判定を無視して浮遊可能に

        if (typeof player !== 'undefined' && player) {
            player.traverse(c => {
                if (c.isMesh && c.material) {
                    const mats = Array.isArray(c.material) ? c.material : [c.material];
                    mats.forEach(m => {
                        if (isOn) {
                            if (m.userData._dbgOrigOpacity === undefined) {
                                m.userData._dbgOrigOpacity = m.opacity;
                                m.userData._dbgOrigTransparent = m.transparent;
                            }
                            m.transparent = true;
                            m.opacity = 0.4;
                        } else if (restoredSpectator) {
                            m.transparent = true; // 観戦継続中は半透明のまま
                            m.opacity = 0.4;
                            delete m.userData._dbgOrigOpacity;
                            delete m.userData._dbgOrigTransparent;
                        } else if (wasSpectatorBeforeDebug) {
                            // 開始時点で観戦の半透明だった分は、観戦終了に合わせて不透明に戻す
                            m.opacity = 1;
                            m.transparent = false;
                            delete m.userData._dbgOrigOpacity;
                            delete m.userData._dbgOrigTransparent;
                        } else {
                            if (m.userData._dbgOrigOpacity !== undefined) {
                                m.opacity = m.userData._dbgOrigOpacity;
                                m.transparent = m.userData._dbgOrigTransparent;
                                delete m.userData._dbgOrigOpacity;
                                delete m.userData._dbgOrigTransparent;
                            }
                        }
                        m.needsUpdate = true;
                    });
                }
            });

            if (isOn) {
                if (typeof verticalVelocity !== 'undefined') verticalVelocity = 0;
                if (typeof isJumping !== 'undefined') isJumping = false;
            } else if (!restoredSpectator) {
                if (typeof isJumping !== 'undefined') isJumping = true; // OFF時は自然落下
            }
        }

        if (typeof window.toggleSpectatorUI === 'function') {
            window.toggleSpectatorUI(isOn ? true : restoredSpectator);
        }

        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) {
            if (isOn) {
                mapBtn.innerText = 'マップ入出力';
                mapBtn.style.backgroundColor = 'rgba(150, 50, 200, 0.85)';
                mapBtn.style.borderColor = '#ffaaFF';
            } else {
                mapBtn.innerText = window.MapManager && window.MapManager.state === 'PROPOSING' ? 'マップ詳細' : 'マップ変更';
                mapBtn.style.backgroundColor = 'rgba(40, 40, 60, 0.85)';
                mapBtn.style.borderColor = 'rgba(100, 200, 255, 0.9)';
            }
        }

        // ★ デバッグ中は元の「ミニゲーム」「あそびかた」ボタンを強制的に隠すクラスを付与
        if (isOn) {
            document.body.classList.add('debug-mode-active');
        } else {
            document.body.classList.remove('debug-mode-active');
        }

        // 座標UIと対象ブロックUIの表示切り替え
        const coordPosUI = document.getElementById('dbg-coord-pos');
        if (coordPosUI) coordPosUI.style.display = isOn ? 'block' : 'none';

        const coordValUI = document.getElementById('dbg-coord-val');
        if (coordValUI) coordValUI.style.display = isOn ? 'block' : 'none';

        if (window.ItemSystem && typeof window.ItemSystem.updateSlotUI === 'function') {
            window.ItemSystem.updateSlotUI();
        }
    }

    // ==========================================
    // ★追加: リアルタイム座標表示UI
    // ==========================================
    function initDebugCoordUI() {
        // 他のJSのsetIntervalに負けず、既存ボタンを強制的に隠すCSSを追加
        const style = document.createElement('style');
        style.innerHTML = `
            body.debug-mode-active #minigame-btn,
            body.debug-mode-active #how-to-play-btn {
                display: none !important;
            }
        `;
        document.head.appendChild(style);

        const screenHeight = window.innerHeight;
        // ミニゲームボタン等と同じ高さに合わせる計算式
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74;

        // ミニゲームボタンの代わりになる「座標表示UI」
        const coordPosUI = document.createElement('div');
        coordPosUI.id = 'dbg-coord-pos';
        coordPosUI.style.cssText = `
            position: absolute; top: ${topExclusionHeight + 15}px; right: 10px;
            padding: 8px 16px; background: rgba(0, 150, 255, 0.85);
            border: 2px solid rgba(255, 255, 255, 0.9); border-radius: 8px;
            color: #fff; font-weight: bold; font-family: sans-serif; font-size: 14px;
            box-shadow: 0 4px 10px rgba(0,0,0,0.4); text-shadow: 1px 1px 2px rgba(0,0,0,0.5);
            pointer-events: none; z-index: 3000; display: none; white-space: nowrap;
        `;

        // あそびかたボタンの代わりになる「対象ブロック表示UI」
        const coordValUI = document.createElement('div');
        coordValUI.id = 'dbg-coord-val';
        coordValUI.style.cssText = `
            position: absolute; top: ${topExclusionHeight + 60}px; right: 10px;
            padding: 8px 16px; background: rgba(255, 0, 255, 0.85);
            border: 2px solid rgba(255, 255, 255, 0.9); border-radius: 8px;
            color: #fff; font-weight: bold; font-family: sans-serif; font-size: 14px;
            box-shadow: 0 4px 10px rgba(0,0,0,0.4); text-shadow: 1px 1px 2px rgba(0,0,0,0.5);
            pointer-events: none; z-index: 3000; display: none; white-space: nowrap;
        `;

        const uiLayer = document.getElementById('ui-layer') || document.body;
        uiLayer.appendChild(coordPosUI);
        uiLayer.appendChild(coordValUI);

        // 毎フレームの座標計算と更新ループ
        const loop = () => {
            if (window._isDebugMapMode && typeof player !== 'undefined' && player && window.MapGenerator) {
                const cell = getTargetCell();
                if (!cell) {
                    coordPosUI.innerText = '新形式マップなし';
                    coordValUI.innerText = '対象: -';
                } else {
                    coordPosUI.innerText = `真下 x:${cell.x} y:${cell.y} z:${cell.z}`;
                    const entry = entryAt(cell.x, cell.y, cell.z);
                    let val = 'なし';
                    if (entry) {
                        val = entry[3] === 'slope'
                            ? `slope ${DIR_ARROW[entry[4]] || ''}${DIR_SHORT[entry[4]] || entry[4] || ''}`
                            : String(entry[3]);
                    }
                    coordValUI.innerText = `真下のブロック: ${val}`;
                }
            }
            requestAnimationFrame(loop);
        };
        loop();
    }

    // ==========================================
    // マップエクスポート（ファイル保存が主方式、クリップボードはフォールバック）
    // ==========================================
    // blocks を検証・重複除去（同じセルは後勝ち）・ソートした配列にする。
    // 不正なエントリがあれば null（import用）。export時は不正分を除いて使うため
    // 呼び出し側で扱いを分ける。
    function normalizeBlocks(blocks, strict) {
        const byCell = new Map();
        for (const b of blocks) {
            const valid = Array.isArray(b) && b.length >= 4 &&
                Number.isInteger(b[0]) && Number.isInteger(b[1]) && Number.isInteger(b[2]) &&
                b[0] >= 0 && b[1] >= 0 && b[2] >= 0 &&
                (b[3] === 'full' || (b[3] === 'slope' && DIRS8.includes(b[4])));
            if (!valid) {
                if (strict) return null;
                console.warn('[Debug Map] 不正なブロックをexportから除外:', b);
                continue;
            }
            const entry = b[3] === 'slope' ? [b[0], b[1], b[2], 'slope', b[4]]
                                           : [b[0], b[1], b[2], 'full'];
            byCell.set(`${b[0]},${b[1]},${b[2]}`, entry);
        }
        return [...byCell.values()].sort((a, b) =>
            a[0] - b[0] || a[2] - b[2] || a[1] - b[1]);
    }

    // エクスポート用データ一式。text はそのまま maps/map_<id>.js として使えるJSコード。
    function buildMapExport() {
        const data = getMapData();
        if (!data) return null;
        const dims = resolveDims(data);
        const blocks = normalizeBlocks(data.blocks, false);
        // size が実ブロックより小さい場合に備え、収まる寸法まで広げる
        blocks.forEach(b => {
            dims.W = Math.max(dims.W, b[0] + 1);
            dims.H = Math.max(dims.H, b[1] + blockHeightOf(b));
            dims.D = Math.max(dims.D, b[2] + 1);
        });
        const id = String(currentMapId()).replace(/[^A-Za-z0-9_$]/g, '_');
        let str = `// Fall_Gra map "${id}" size:[${dims.W}, ${dims.H}, ${dims.D}] blocks:${blocks.length}\n`;
        str += `window.MapData_${id} = {\n`;
        str += `  size: [${dims.W}, ${dims.H}, ${dims.D}],\n`;
        str += `  blocks: [\n`;
        for (const b of blocks) {
            str += b[3] === 'slope'
                ? `    [${b[0]}, ${b[1]}, ${b[2]}, "slope", "${b[4]}"],\n`
                : `    [${b[0]}, ${b[1]}, ${b[2]}, "full"],\n`;
        }
        str += `  ]\n};\n`;
        return {
            id,
            fileName: `map_${id}.js`,
            text: str,
            dims,
            blockCount: blocks.length
        };
    }

    function formatBytes(bytes) {
        if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
        return `${Math.max(1, Math.round(bytes / 1024))}KB`;
    }

    function copyViaExecCommand(text) {
        const textArea = document.createElement("textarea");
        textArea.value = text;
        textArea.setAttribute('readonly', '');
        // 画面外・不可視でも選択できるようにする（user-select:none の影響も避ける）
        textArea.style.cssText = 'position:fixed; top:0; left:0; width:2em; height:2em; padding:0; border:none; outline:none; box-shadow:none; background:transparent; color:transparent; font-size:16px; -webkit-user-select:text; user-select:text;';
        document.body.appendChild(textArea);
        let ok = false;
        try {
            textArea.focus();
            textArea.select();
            textArea.setSelectionRange(0, text.length);
            ok = document.execCommand('copy') === true; // 戻り値で成功判定する
        } catch (e) {
            ok = false;
        }
        document.body.removeChild(textArea);
        return ok;
    }

    function copyTextToClipboard(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return navigator.clipboard.writeText(text)
                .then(() => true)
                .catch(() => copyViaExecCommand(text));
        }
        return Promise.resolve(copyViaExecCommand(text));
    }

    function exportInfo(exp) {
        return `（${exp.id} size:[${exp.dims.W}, ${exp.dims.H}, ${exp.dims.D}] blocks:${exp.blockCount}）`;
    }

    // 旧方式: クリップボードコピー。成功/失敗をログに出し、Promise<boolean> を返す
    function exportMapToClipboard() {
        const exp = buildMapExport();
        const logResult = (ok) => {
            addDebugLog(ok
                ? `<span style="color:#00ff00;">マップデータをクリップボードにコピーしました！${exportInfo(exp)}<br>そのまま Muse に貼って渡してください。</span>`
                : '<span style="color:#ff0000;">コピーに失敗しました。もう一度 export copy するか、「マップ入出力」ボタンのエクスポートを試してください。</span>');
            return ok;
        };
        if (!exp) return Promise.resolve(logResult(false));
        return copyTextToClipboard(exp.text).then(logResult).catch(() => logResult(false));
    }

    // Blob + a[download] でファイル保存を要求する。要求できたらバイト数、
    // この方法が使えない環境では null を返す。
    // 注意: WebView 側がダウンロードを処理しない場合、ここでは検知できない
    // （例外も出ない）ため、呼び出し側のログでは「保存を要求しました」と伝える。
    function downloadTextFile(fileName, text) {
        if (typeof Blob === 'undefined' || typeof URL === 'undefined' ||
            typeof URL.createObjectURL !== 'function') {
            return null;
        }
        const blob = new Blob([text], { type: 'text/javascript;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        if (!('download' in a)) {
            URL.revokeObjectURL(url);
            return null;
        }
        a.href = url;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        // 早すぎる解放でダウンロードが取り消される環境があるため遅らせる
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return blob.size;
    }

    function isAppleTouchDevice() {
        const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
        if (/iPhone|iPad|iPod/.test(ua)) return true;
        // iPadOS は Macintosh を名乗ることがある
        return /Macintosh/.test(ua) &&
            typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1;
    }

    // iPhone/iPad では共有シート経由の「ファイルに保存」が確実なため、
    // ファイル共有が使える場合はそちらを優先する。
    // 共有できたらバイト数、使えない環境では null、ユーザーが閉じたら AbortError。
    async function tryShareMapFile(exp) {
        if (typeof File === 'undefined' || typeof navigator === 'undefined' ||
            typeof navigator.canShare !== 'function' ||
            typeof navigator.share !== 'function') {
            return null;
        }
        let file;
        try {
            file = new File([exp.text], exp.fileName, { type: 'text/javascript' });
        } catch (e) {
            return null;
        }
        if (!navigator.canShare({ files: [file] })) return null;
        await navigator.share({ files: [file], title: exp.fileName });
        return file.size;
    }

    // 主方式: map_<id>.js ファイルとして保存を要求する。
    // ファイル保存が使えない/失敗した場合はクリップボードコピーへフォールバックする。
    async function exportMapFile() {
        const exp = buildMapExport();
        if (!exp) {
            addDebugLog('<span style="color:#ff0000;">エクスポートできません。新形式マップが読み込まれていません。</span>');
            return false;
        }
        try {
            if (isAppleTouchDevice()) {
                const sharedSize = await tryShareMapFile(exp);
                if (sharedSize !== null) {
                    addDebugLog(`<span style="color:#00ff00;">${exp.fileName}（約${formatBytes(sharedSize)}）を共有しました！${exportInfo(exp)}<br>「ファイルに保存」したファイルを Muse に渡してください。</span>`);
                    return true;
                }
            }
            const size = downloadTextFile(exp.fileName, exp.text);
            if (size !== null) {
                addDebugLog(`<span style="color:#00ff00;">${exp.fileName}（約${formatBytes(size)}）の保存を要求しました！${exportInfo(exp)}<br>ダウンロードされたファイルを Muse に渡してください。保存されない場合は「マップ入出力」のコピー（旧方式）を試してください。</span>`);
                return true;
            }
            throw new Error('ファイル保存が使えない環境です');
        } catch (e) {
            if (e && e.name === 'AbortError') {
                // ユーザーが共有シートを閉じただけなので、コピーへは落とさない
                addDebugLog('<span style="color:#ffaa00;">ファイル保存をキャンセルしました。</span>');
                return false;
            }
            console.warn('[Debug Map] ファイル保存に失敗、クリップボードへフォールバック:', e);
            const ok = await copyTextToClipboard(exp.text).catch(() => false);
            addDebugLog(ok
                ? `<span style="color:#ffaa00;">ファイル保存が使えなかったため、クリップボードにコピーしました。${exportInfo(exp)}<br>そのまま Muse に貼って渡してください。</span>`
                : '<span style="color:#ff0000;">エクスポートに失敗しました。もう一度 export するか、「マップ入出力」ボタンのエクスポートを試してください。</span>');
            return ok;
        }
    }

    // ==========================================
    // インポート用パース（新形式 / 旧・数字列形式）
    // ==========================================
    // 新形式オブジェクトを検証して {size, blocks} に正規化する。
    // size より外のブロックがあれば size を広げて収める。
    function validateVoxelMap(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
            !Array.isArray(value.blocks)) {
            throw new Error('新形式 {size:[W,H,D], blocks:[...]} ではありません');
        }
        let W = 1, H = 1, D = 1;
        if (value.size !== undefined) {
            if (!Array.isArray(value.size) || value.size.length < 3 ||
                !value.size.slice(0, 3).every(v => Number.isInteger(v) && v > 0)) {
                throw new Error('size は正の整数3つの配列にしてください');
            }
            [W, H, D] = value.size;
        }
        const blocks = normalizeBlocks(value.blocks, true);
        if (!blocks) {
            throw new Error('blocks に不正なエントリがあります（[x,y,z,"full"] / [x,y,z,"slope",向き8方向]）');
        }
        blocks.forEach(b => {
            W = Math.max(W, b[0] + 1);
            H = Math.max(H, b[1] + blockHeightOf(b));
            D = Math.max(D, b[2] + 1);
        });
        return { size: [W, H, D], blocks };
    }

    // 旧形式の数字列セルを固体レイヤー列にする。
    // 右端が最下層、奇数桁目（右から）が固体・偶数桁目が空白、各桁が半ブロック高さ。
    function parseOldCell(value) {
        const str = String(value).trim();
        if (!/^\d+$/.test(str)) throw new Error(`旧形式のセル値が不正です: ${value}`);
        const layers = [];
        let y = 0;
        let isSolid = true;
        for (let i = str.length - 1; i >= 0; i--) {
            const d = parseInt(str[i], 10);
            if (isSolid && d > 0) layers.push({ bottom: y, top: y + d });
            y += d;
            isSolid = !isSolid;
        }
        return layers;
    }

    // 旧形式で奇数桁の最上部だった坂道の登り方向を、隣接セルから推定する（8方向）。
    // 登り側に高い平地・下り側に低い平地がある方向を高く評価する。
    function inferSlopeDir(columns, W, D, x, z, layer) {
        const high = layer.top + 1, low = layer.top - 1; // 坂道は low から high へ1ブロック上がる
        const layersAt = (nx, nz) =>
            (nx < 0 || nx >= W || nz < 0 || nz >= D) ? null : columns[nx][nz];
        let bestDir = 'east', bestScore = -Infinity;
        for (const dir of DIRS8) {
            const [dx, dz] = DIR_VEC[dir];
            let score = (dx !== 0 && dz !== 0) ? -0.5 : 0; // 同点なら直交方向を優先
            const up = layersAt(x + dx, z + dz);
            if (!up) {
                score -= 1; // 枠外へ登る坂道は考えにくい
            } else {
                for (const l of up) {
                    if (l.bottom <= low && l.top >= high) {
                        if (l.top === high && (l.top - l.bottom) % 2 === 0) score += 3;      // 高い平地に接続
                        else if (l.top > high) score += 2;                                    // 壁が続いている
                        else score += 1;                                                      // 同じ高さの坂道が続く
                    }
                }
            }
            const down = layersAt(x - dx, z - dz);
            if (!down) {
                score += 1; // 枠外へ下る
            } else {
                let covers = false;
                for (const l of down) {
                    if (l.top === low && (l.top - l.bottom) % 2 === 0) score += 3;          // 低い平地から接続
                    else if (l.bottom <= low && l.top >= high) covers = true;                 // 下り側も同じ高さ
                }
                if (covers) score -= 2;
                else if (!down.some(l => l.top >= low)) score += 1;                          // 下り側が低い/空
            }
            if (score > bestScore) { bestScore = score; bestDir = dir; }
        }
        return bestDir;
    }

    // 旧・数字列配列 [[6,2,...],...] をボクセル形式へ変換する
    function convertOldMap(rows) {
        if (!Array.isArray(rows) || rows.length === 0 ||
            !Array.isArray(rows[0]) || rows[0].length === 0) {
            throw new Error('旧形式の配列が空です');
        }
        const W = rows.length, D = rows[0].length;
        const columns = [];
        let maxTop = 1;
        for (let x = 0; x < W; x++) {
            if (!Array.isArray(rows[x]) || rows[x].length !== D) {
                throw new Error('旧形式の行の長さが不揃いです');
            }
            columns[x] = [];
            for (let z = 0; z < D; z++) {
                columns[x][z] = parseOldCell(rows[x][z]);
                columns[x][z].forEach(l => {
                    // 坂道層の上面は layer.top+1 まで上がる
                    const t = l.top + ((l.top - l.bottom) % 2 === 1 ? 1 : 0);
                    maxTop = Math.max(maxTop, t);
                });
            }
        }
        const blocks = [];
        for (let x = 0; x < W; x++) {
            for (let z = 0; z < D; z++) {
                for (const layer of columns[x][z]) {
                    const d = layer.top - layer.bottom;
                    // 半ブロックごとに1セル。奇数厚（坂道層）は最上セルに slope
                    // （底面=layer.top-1、上面は layer.top+1 まで1ブロック上がる）、
                    // それ以外（偶数厚の全セルと坂道層の下部）は full
                    for (let y = layer.bottom; y < layer.top; y++) {
                        if (y === layer.top - 1 && d % 2 === 1) {
                            blocks.push([x, y, z, 'slope',
                                         inferSlopeDir(columns, W, D, x, z, layer)]);
                        } else {
                            blocks.push([x, y, z, 'full']);
                        }
                    }
                }
            }
        }
        blocks.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1]);
        return { size: [W, maxTop, D], blocks };
    }

    // import テキストを {data, converted} にする。
    // 受け付ける形: window.MapData_<id> = {...}; / MapData_<id> = {...} / {...} / 旧配列
    function parseImportedMap(text) {
        const trimmed = String(text || '').trim();
        if (!trimmed) throw new Error('入力が空です');
        let value;
        const assignMatch = trimmed.match(
            /^(?:\/\/[^\n]*\n\s*)*(?:window\s*\.\s*)?(MapData_[A-Za-z0-9_$]+)\s*=/);
        if (assignMatch) {
            const name = assignMatch[1];
            const hadPrev = Object.prototype.hasOwnProperty.call(window, name);
            const prev = window[name];
            const fakeWindow = {};
            // window.MapData_x への代入は偽windowで受け、検証前に実データを上書きしない
            new Function('window', trimmed + '\n;return window;')(fakeWindow);
            value = fakeWindow[name];
            if (value === undefined) {
                // window. なしの代入はグローバルに入るので拾って元に戻す
                value = window[name];
                if (hadPrev) window[name] = prev; else delete window[name];
            }
            if (value === undefined) throw new Error(`${name} への代入が見つかりません`);
        } else {
            // オブジェクトリテラルでも読めるよう括弧で包む（末尾の ; は除去）
            value = new Function('return (' + trimmed.replace(/;\s*$/, '') + ')')();
        }
        if (Array.isArray(value)) {
            return { data: convertOldMap(value), converted: true };
        }
        return { data: validateVoxelMap(value), converted: false };
    }

    // ==========================================
    // 2. マップエクスポート / インポート ウィンドウ
    // ==========================================
    function initDebugMapWindow() {
        const win = document.createElement('div');
        win.id = 'dbg-map-window';
        win.style.cssText = `
            position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
            width: 90%; max-width: 400px; background: rgba(20,20,30,0.95);
            border: 3px solid #ff00ff; border-radius: 12px; padding: 15px;
            display: none; flex-direction: column; z-index: 3000; box-shadow: 0 10px 40px rgba(0,0,0,0.8);
            color: white; font-family: sans-serif; pointer-events: auto;
        `;
        win.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #555; padding-bottom:10px; margin-bottom:15px;">
                <span style="font-size:16px; font-weight:bold; color:#ff00ff;">🛠 マップ入出力ツール</span>
                <button id="dbg-map-close" style="background:none; border:none; color:white; font-size:20px; cursor:pointer; font-weight:bold;">❌</button>
            </div>
            <button id="dbg-btn-import" style="padding:12px; margin-bottom:10px; background:#4CAF50; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer; box-shadow: 0 4px 6px rgba(0,0,0,0.4);">⬇️ マップをインポート</button>
            <button id="dbg-btn-export" style="padding:12px; background:#2196F3; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer; box-shadow: 0 4px 6px rgba(0,0,0,0.4);">⬆️ マップをファイルに保存（エクスポート）</button>
            <button id="dbg-btn-export-copy" style="padding:8px; margin-top:8px; background:#555; color:white; border:none; border-radius:8px; font-size:12px; cursor:pointer;">クリップボードにコピー（旧方式・保存できない時用）</button>

            <div id="dbg-import-area" style="display:none; flex-direction:column; margin-top:15px;">
                <textarea id="dbg-import-text" rows="8" style="width:100%; background:#111; color:#0f0; font-family:monospace; border:1px solid #555; border-radius:4px; padding:5px; margin-bottom:10px; box-sizing:border-box;" placeholder='window.MapData_default = { size:[W,H,D], blocks:[[x,y,z,"full"],[x,y,z,"slope","east"]] }; の形式で入力（旧・数字列配列も可）'></textarea>
                <button id="dbg-btn-apply" style="padding:10px; background:#ff9800; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer; box-shadow: 0 4px 6px rgba(0,0,0,0.4);">OK (適用する)</button>
            </div>
        `;
        document.body.appendChild(win);

        const preventTouch = (e) => e.stopPropagation();
        win.addEventListener('mousedown', preventTouch);
        win.addEventListener('touchstart', preventTouch, {passive:false});

        document.getElementById('dbg-map-close').addEventListener('click', () => {
            win.style.display = 'none';
            document.getElementById('dbg-import-area').style.display = 'none';
        });

        document.getElementById('dbg-btn-export').addEventListener('click', () => {
            exportMapFile().then(ok => {
                if (ok) win.style.display = 'none'; // 失敗時は開いたままにして再試行できるようにする
            });
        });

        document.getElementById('dbg-btn-export-copy').addEventListener('click', () => {
            exportMapToClipboard().then(ok => {
                if (ok) win.style.display = 'none';
            });
        });

        document.getElementById('dbg-btn-import').addEventListener('click', () => {
            document.getElementById('dbg-import-area').style.display = 'flex';
        });

        document.getElementById('dbg-btn-apply').addEventListener('click', () => {
            const text = document.getElementById('dbg-import-text').value;
            try {
                const { data, converted } = parseImportedMap(text);
                window.MapGenerator.rawMapData = data;
                window['MapData_' + currentMapId()] = data;

                rebuildMeshDirectly();

                if (typeof player !== 'undefined' && player) {
                    player.position.set(0, 20, 0);
                }
                addDebugLog(`<span style="color:#00ff00;">マップをインポートしました！ size:[${data.size.join(', ')}] blocks:${data.blocks.length}${converted ? '（旧形式から変換）' : ''}</span>`);
                win.style.display = 'none';
                document.getElementById('dbg-import-area').style.display = 'none';
                document.getElementById('dbg-import-text').value = '';
            } catch(e) {
                alert('インポートできません: ' + e.message);
            }
        });
    }

    // ==========================================
    // 3. チャットとUIフック
    // ==========================================
    function showDebugHelp() {
        addDebugLog('<span style="color:#00ffff;">[DEBUG] チャットに数字を入力すると所持アイテム（ブラシ）が変わります' +
            '<br>0=削除　1=フルブロック' +
            '<br>2=坂道（向き自動。向いている方角に最も近い8方向が登り方向になります）' +
            '<br>アイテムスロットをタップ（使用）すると、自分のいるセルのひとつ真下のセルを変更します' +
            '<br>（1=真下から1ブロック分のフルブロック、2=真下から1ブロック上がる坂道、0=真下のブロック削除）' +
            '<br>export=現状のマップデータを map_&lt;id&gt;.js ファイルとして保存（Muse にファイルを渡す用）' +
            '<br>export copy=クリップボードにコピー（旧方式）、trim=余白削除、/dbg_off=終了' +
            '<br>言葉での選択も可: full / slope [向き] / erase</span>');
    }

    // ブラシを選んでスロットに装備する
    function setBrush(brush) {
        currentBrush = brush;
        if (window.ItemSystem) {
            if (!brushEquipped) {
                savedCanPickup = window.ItemSystem.canPickup;
                brushEquipped = true;
            }
            window.ItemSystem.mySlotItem = 'debug_brush';
            window.ItemSystem.canPickup = false;
            if (typeof window.ItemSystem.updateSlotUI === 'function') {
                window.ItemSystem.updateSlotUI();
            }
        }
        addDebugLog(`<span style="color:#00ffff;">[DEBUG] ブラシを [${brushLabel()}] に設定しました</span>`);
    }

    function hookChatSystem() {
        const origSend = window.sendChatMessage;
        window.sendChatMessage = function(text) {
            const trimmedText = typeof text === 'string' ? text.trim() : text;
            if (window._isDebugMapMode && trimmedText === 'export') {
                exportMapFile();
                return; // チャットとしては送信しない
            }
            if (window._isDebugMapMode && trimmedText === 'export copy') {
                exportMapToClipboard();
                return; // チャットとしては送信しない
            }
            if (text === '/dbg_map') {
                const wasOff = !window._isDebugMapMode;
                toggleDebug(true);
                addDebugLog('<span style="color:#00ff00; font-weight:bold;">[DEBUG] マップ制作モード: ON</span>');
                if (wasOff) showDebugHelp();
                return;
            }
            if (text === '/dbg_off') {
                toggleDebug(false);
                // ブラシを入れていた時だけスロットを空にする（通常アイテムは消さない）
                if (window.ItemSystem && (brushEquipped || window.ItemSystem.mySlotItem === 'debug_brush')) {
                    if (window.ItemSystem.mySlotItem === 'debug_brush' || !window.ItemSystem.mySlotItem) {
                        window.ItemSystem.mySlotItem = null;
                        window.ItemSystem.canPickup = savedCanPickup;
                    }
                    brushEquipped = false;
                    if (typeof window.ItemSystem.updateSlotUI === 'function') {
                        window.ItemSystem.updateSlotUI();
                    }
                }
                addDebugLog('<span style="color:#ffaa00; font-weight:bold;">[DEBUG] マップ制作モード: OFF</span>');
                return;
            }
            if (window._isDebugMapMode && typeof trimmedText === 'string') {
                const lower = trimmedText.toLowerCase();
                const tokens = lower.split(/\s+/);
                const head = tokens[0];

                if (head === 'help' || head === '使い方') {
                    showDebugHelp();
                    return;
                }
                if (head === 'trim' || head === 'トリム') {
                    trimMap();
                    return;
                }
                if (tokens.length === 1 && DIGIT_BRUSH[head]) {
                    // 0=削除 / 1=フルブロック / 2=坂道（向き自動）のみ
                    const b = DIGIT_BRUSH[head];
                    setBrush({ type: b.type, dir: b.dir, code: head });
                    return;
                }
                if (['full', '平地', 'ブロック'].includes(head) && tokens.length === 1) {
                    setBrush({ type: 'full', dir: null, code: '1' });
                    return;
                }
                if (['erase', 'del', 'delete', '消す', '削除'].includes(head) && tokens.length === 1) {
                    setBrush({ type: 'erase', dir: null, code: '0' });
                    return;
                }
                if (['slope', '坂道', 'スロープ'].includes(head)) {
                    if (tokens.length === 1) {
                        setBrush({ type: 'slope', dir: null, code: '2' }); // 向きは置く瞬間の向き（2と同じ）
                    } else if (tokens.length === 2 && DIR_ALIASES[tokens[1]]) {
                        setBrush({ type: 'slope', dir: DIR_ALIASES[tokens[1]], code: null });
                    } else {
                        addDebugLog('<span style="color:#ff0000;">[DEBUG] 向きは east/west/south/north/northeast/northwest/southeast/southwest のどれかで指定してください</span>');
                    }
                    return;
                }
                if (tokens.length === 1 && DIR_ALIASES[head]) {
                    setBrush({ type: 'slope', dir: DIR_ALIASES[head], code: null });
                    return;
                }
                if (/^[+-]?(\d+|\d+\.\d*|\.\d+)$/.test(trimmedText)) {
                    // 3〜9 を含む対象外の数値は、誤ってチャット送信されないよう
                    // 案内ログだけ出して止める（ブラシは変わらない）
                    addDebugLog('<span style="color:#ff0000;">[DEBUG] ブラシは 0=削除、1=フルブロック、2=坂道（向き自動）のみです</span>');
                    return;
                }
            }
            if (origSend) origSend.call(window, text);
        };
    }

    function hookMapChangeButton() {
        const onGlobalClick = (e) => {
            if (!window._isDebugMapMode) return;

            let target = e.target;
            while (target && target !== document) {
                if (target.id === 'map-change-btn') {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    document.getElementById('dbg-map-window').style.display = 'flex';
                    return;
                }
                target = target.parentNode;
            }
        };

        document.addEventListener('click', onGlobalClick, true);
        document.addEventListener('touchstart', onGlobalClick, {passive: false, capture: true});
    }

    function hookSlotUI() {
        const onGlobalSlotClick = (e) => {
            if (!window._isDebugMapMode) return;
            let target = e.target;
            while (target && target !== document) {
                if (target.id === 'item-slot' && window.ItemSystem.mySlotItem === 'debug_brush') {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    applyBrushToMap();
                    return;
                }
                target = target.parentNode;
            }
        };

        document.addEventListener('mousedown', onGlobalSlotClick, true);
        document.addEventListener('touchstart', onGlobalSlotClick, {passive: false, capture: true});

        origUpdateSlotUI = window.ItemSystem.updateSlotUI;
        window.ItemSystem.updateSlotUI = function() {
            if (window._isDebugMapMode && this.mySlotItem === 'debug_brush') {
                const slot = this.slotUI;
                if (slot) {
                    slot.classList.add('active');
                    slot.style.border = '2px solid #ff00ff';
                    slot.style.boxShadow = '0 0 10px #ff00ff';
                    let symbol, label;
                    const code = currentBrush.code ? currentBrush.code + ' ' : '';
                    if (currentBrush.type === 'full') {
                        symbol = '■'; label = code + 'full';
                    } else if (currentBrush.type === 'erase') {
                        symbol = '✕'; label = code + 'erase';
                    } else if (currentBrush.dir) {
                        symbol = DIR_ARROW[currentBrush.dir];
                        label = `${code}slope ${DIR_SHORT[currentBrush.dir]}`;
                    } else {
                        symbol = '◢'; label = code + 'slope auto';
                    }
                    slot.innerHTML =
                        `<div style="pointer-events:none; text-align:center; color:white; text-shadow:0 0 5px #ff00ff;">` +
                        `<div style="font-size:22px; font-weight:bold; line-height:1.1;">${symbol}</div>` +
                        `<div style="font-size:11px; font-weight:bold;">${label}</div></div>`;
                }
            } else {
                if (this.slotUI) {
                    this.slotUI.style.border = '';
                    this.slotUI.style.boxShadow = '';
                }
                if (origUpdateSlotUI) origUpdateSlotUI.call(this);
            }
        };
    }

    // ==========================================
    // 4. ブラシ適用（足元セルに置く/消す）とマップの拡張・トリミング
    // ==========================================
    // 寸法変更でセルのワールド座標がずれる分、プレイヤーとカメラを一緒に動かす。
    // shiftX/shiftZ はブロック添字の移動量（拡張で負側に広げたとき正、trimで負）
    function shiftPlayerForResize(cell, shiftX, shiftZ, newW, newD) {
        const dx = (shiftX + cell.W / 2 - newW / 2) * cell.bs;
        const dz = (shiftZ + cell.D / 2 - newD / 2) * cell.bs;
        if (typeof player !== 'undefined' && player) {
            player.position.x += dx;
            player.position.z += dz;
        }
        if (typeof camera !== 'undefined' && camera) {
            camera.position.x += dx;
            camera.position.z += dz;
        }
    }

    // 枠外セルに置けるよう size を広げる。負側に広げた場合は全ブロックの添字をずらす。
    // heightUnits はブラシが占める高さ（full/slope とも2単位=1ブロック）。
    // 戻り値: 拡張後の対象セル座標 {x, z}
    function expandMapToFit(cell, heightUnits) {
        const shiftX = cell.x < 0 ? -cell.x : 0;
        const shiftZ = cell.z < 0 ? -cell.z : 0;
        const newW = Math.max(cell.W + shiftX, cell.x + shiftX + 1);
        const newD = Math.max(cell.D + shiftZ, cell.z + shiftZ + 1);
        const newH = Math.max(cell.H, cell.y + heightUnits);
        if (shiftX === 0 && shiftZ === 0 &&
            newW === cell.W && newD === cell.D && newH === cell.H &&
            Array.isArray(cell.data.size)) {
            return { x: cell.x, z: cell.z };
        }
        if (shiftX !== 0 || shiftZ !== 0) {
            cell.data.blocks.forEach(b => {
                if (Array.isArray(b)) { b[0] += shiftX; b[2] += shiftZ; }
            });
        }
        cell.data.size = [newW, newH, newD];
        shiftPlayerForResize(cell, shiftX, shiftZ, newW, newD);
        syncMapDataRef();
        addDebugLog(`<span style="color:#00ffff;">[DEBUG] マップを拡張しました size:[${newW}, ${newH}, ${newD}]` +
            ((shiftX !== 0 || shiftZ !== 0)
                ? '（原点がずれたため spawnGrid の位置もずれます）' : '') + '</span>');
        return { x: cell.x + shiftX, z: cell.z + shiftZ };
    }

    // ブロックのない外周の余白を削る（y方向は上面の高さまで。底面は動かさない）
    function trimMap() {
        const cell = getTargetCell();
        if (!cell) {
            addDebugLog('<span style="color:#ff0000;">[DEBUG] 新形式マップが読み込まれていません</span>');
            return;
        }
        const blocks = cell.data.blocks.filter(b => Array.isArray(b));
        if (blocks.length === 0) {
            addDebugLog('<span style="color:#ff0000;">[DEBUG] ブロックがないため trim できません</span>');
            return;
        }
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, maxTop = 1;
        blocks.forEach(b => {
            minX = Math.min(minX, b[0]); maxX = Math.max(maxX, b[0]);
            minZ = Math.min(minZ, b[2]); maxZ = Math.max(maxZ, b[2]);
            maxTop = Math.max(maxTop, b[1] + blockHeightOf(b));
        });
        const newW = maxX - minX + 1;
        const newD = maxZ - minZ + 1;
        if (minX === 0 && minZ === 0 && newW === cell.W && newD === cell.D && maxTop === cell.H) {
            addDebugLog('<span style="color:#00ffff;">[DEBUG] 余白はありません</span>');
            return;
        }
        blocks.forEach(b => { b[0] -= minX; b[2] -= minZ; });
        cell.data.size = [newW, maxTop, newD];
        shiftPlayerForResize(cell, -minX, -minZ, newW, newD);
        syncMapDataRef();
        rebuildMeshDirectly();
        addDebugLog(`<span style="color:#00ffff;">[DEBUG] trim しました size:[${newW}, ${maxTop}, ${newD}]` +
            ((minX !== 0 || minZ !== 0)
                ? '（原点がずれたため spawnGrid の位置もずれます）' : '') + '</span>');
    }

    function applyBrushToMap() {
        const cell = getTargetCell();
        if (!cell) {
            addDebugLog('<span style="color:#ff0000;">[DEBUG] 新形式マップが読み込まれていません</span>');
            return;
        }
        const { y } = cell;

        if (currentBrush.type === 'erase') {
            // 真下セルのブロックを消す（slope の上半分なら坂道ごと）
            const entry = entryAt(cell.x, y, cell.z);
            if (!entry) {
                addDebugLog(`<span style="color:#ffaa00;">[DEBUG] (${cell.x}, ${y}, ${cell.z}) には消すブロックがありません</span>`);
                return;
            }
            setEntry(cell.x, y, cell.z, null);
            rebuildMeshDirectly();
            return;
        }

        if (y < 0) {
            addDebugLog('<span style="color:#ff0000;">[DEBUG] y=0 より下には置けません</span>');
            return;
        }
        const type = currentBrush.type;
        const dir = type === 'slope' ? (currentBrush.dir || facingDir()) : null;
        // full は1ブロック分として真下 y と y+1 の2セル、slope は真下 y に1エントリで
        // y から y+2 まで上がる（y+1 も占める）。重なる既存ブロックは置き換える。
        const cellCount = 2;

        // 枠外ならマップを広げる（添字がずれる場合があるため座標を取り直す。
        // H は最上セル y+cellCount-1 の上面 = y+cellCount まで）
        const { x, z } = expandMapToFit(cell, cellCount);

        if (type === 'slope') {
            setEntry(x, y, z, type, dir);
            addDebugLog(`<span style="color:#00ffff;">[DEBUG] 坂道を設置しました（登り方向: ${DIR_JA[dir]}${DIR_ARROW[dir]}${currentBrush.dir ? '' : '・向き自動'}） (${x}, ${y}, ${z})</span>`);
        } else {
            for (let i = 0; i < cellCount; i++) {
                setEntry(x, y + i, z, type, dir);
            }
        }
        rebuildMeshDirectly();
    }

    function disposeMesh(mesh) {
        if (!mesh) return;
        const disposeOne = (c) => {
            if (c.geometry && typeof c.geometry.dispose === 'function') c.geometry.dispose();
            if (c.material) {
                const mats = Array.isArray(c.material) ? c.material : [c.material];
                mats.forEach(m => { if (m && typeof m.dispose === 'function') m.dispose(); });
            }
        };
        if (typeof mesh.traverse === 'function') mesh.traverse(disposeOne);
        else disposeOne(mesh);
    }

    function rebuildMeshDirectly() {
        if (typeof scene === 'undefined' || !scene || !window.MapGenerator) return;

        if (window.mapMesh) {
            scene.remove(window.mapMesh);
            disposeMesh(window.mapMesh);
            window.mapMesh = null;
        }

        for (let i = scene.children.length - 1; i >= 0; i--) {
            let c = scene.children[i];
            if (c.userData && c.userData.isTerrain) {
                scene.remove(c);
            }
        }

        try {
            window.mapMesh = window.MapGenerator.createMesh();
            window.mapMesh.userData.isTerrain = true;
            scene.add(window.mapMesh);
        } catch(e) {
            console.error("Debug Map: createMesh error", e);
        }

        if (window.MapManager && window.MapManager.preview && window.MapManager.preview.scene) {
            if (window.MapManager.preview.mesh) {
                window.MapManager.preview.scene.remove(window.MapManager.preview.mesh);
                disposeMesh(window.MapManager.preview.mesh);
            }
            try {
                window.MapManager.preview.mesh = window.MapGenerator.createMesh();
                const mat = window.MapManager.preview.mesh.material;
                const mats = Array.isArray(mat) ? mat : (mat ? [mat] : []);
                mats.forEach(m => { if ('roughness' in m) m.roughness = 1.0; });
                window.MapManager.preview.scene.add(window.MapManager.preview.mesh);
            } catch(e) {}
        }
    }

    // ==========================================
    // 既存システムの準備完了を待ってから初期化
    // ==========================================
    const checkReady = setInterval(() => {
        if (document.getElementById('jump-btn') && typeof window.sendChatMessage === 'function' && window.ItemSystem && window.MapManager) {
            clearInterval(checkReady);
            initDebugSystem();
        }
    }, 500);

})();
