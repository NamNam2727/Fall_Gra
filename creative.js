// =====================================
// creative.js
// クリエイティブモード（マップメイク）とオリジナルマップQR。
//
// 仕様（2026-12-24 ユーザー確定）:
//  - タイトル画面の別枠ボタンから入室。SDK連携はOFFで、遊ぶには
//    一度タイトルに戻る。最初は何もブロックがなく何も置けない。
//    読み込みボタンからフラット（縦×横入力・厚さ1ブロック・初期30×30）
//    かQRマップ読み込みを選ぶ。
//  - アイテムスロットをタップすると選択パネル（削除／フル／坂道8方向／
//    空＝テストプレイ／スポーン＝現在地と向き。歩行・飛行は右上ボタン）。
//    ブロックの面タップで適用。右上のボタンでカメラ/移動モード切替。
//    カメラモードではドラッグでカメラ角度（上下含む）と向きを制御。
//    補助機能（元に戻す・範囲塗り・対称）は入れない。
//  - サイズ・高さ上限なし。端が消えたり下面が増減したらその都度
//    サイズを更新する（内部座標は負方向にも拡張できる絶対座標）。
//  - 容量ゲージ常時表示（圧縮後バイト数/2,300）。超過しても作れるが
//    QR保存は不可。圧縮はお絵描きバトルと同じ pako deflate、
//    QRはバイトモード・誤り訂正L・800px。
//  - QR保存: ユーザー名のみ登録（ID不要）、スポーン含む、マップ名なし。
//    保存前に全体プレビューを回転させて角度を選び、右にスクリーン
//    ショット、左にQR、上にアイコンと名前の合成画像を長押し保存。
//    再保存制限なし。Androidユーザーも保存可だが表記は作成者名。
//  - 複数人クリエイト: マルチプレイ申請でCloudflareアドレス共有。
//    招待された全員が編集可。作成者はGRAVITYで作業している最初の1人。
//  - 通常部屋ではマップ変更メニューの読み込むボタンからQR読込→申請→
//    投票（申請はAndroid不可）。データはゲーム中のみCloudflareの
//    部屋に載せ、全員が受け取って切り替わる。
//  - 作業中データはlocalStorageにも保存し、起動時に残っていれば
//    前回の続きから作るか確認する。
//
// ライブラリ（pako / QRCode / jsQR）はお絵描きバトルと同じグローバル
// API前提で、CDNから任意読み込みする。失敗してもゲームは起動する。
// =====================================

(function () {
    'use strict';

    const QR_LIMIT = 2300;
    const LINK_BASE = window.__fallGraLinkBase || 'https://fall-gras-link.namnam2727.workers.dev';
    const LINK_WS = window.__fallGraLinkWs || 'wss://fall-gras-link.namnam2727.workers.dev/ws';
    const SLOPE_DIRS = ['east', 'west', 'south', 'north', 'northeast', 'northwest', 'southeast', 'southwest'];
    const SLOPE_LABELS = { east: '東', west: '西', south: '南', north: '北', northeast: '北東', northwest: '北西', southeast: '南東', southwest: '南西' };
    const SLOPE_ARROWS = { east: '➡', west: '⬅', south: '⬇', north: '⬆', northeast: '↗', northwest: '↖', southeast: '↘', southwest: '↙' };
    const WORK_STORAGE_KEY = 'fallGraCreativeWorkV1';

    // ==========================================
    // ライブラリの任意読み込み
    // ==========================================
    const LIB_URLS = {
        pako: 'https://cdn.jsdelivr.net/npm/pako@2.1.0/dist/pako.min.js',
        QRCode: 'https://cdn.jsdelivr.net/npm/qrcode@1.5.1/build/qrcode.min.js',
        jsQR: 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js'
    };
    const libPromises = {};
    function loadLib(name) {
        if (window[name]) return Promise.resolve(true);
        if (libPromises[name]) return libPromises[name];
        libPromises[name] = new Promise((resolve) => {
            const script = document.createElement('script');
            script.src = LIB_URLS[name];
            script.onload = () => resolve(!!window[name]);
            script.onerror = () => { libPromises[name] = null; resolve(false); };
            document.head.appendChild(script);
        });
        return libPromises[name];
    }
    function ensureLibs(names) {
        return Promise.all(names.map(loadLib)).then((r) => r.every(Boolean));
    }

    // ==========================================
    // マップコーデック（QR・サーバー・localStorage共通）
    // 形式（deflate前）:
    //   'FGCM' + version(1) + 作者名(u8長+UTF-8)
    //   + スポーン x,z,y(各i32, 絶対座標・yは半ブロック単位)
    //   + スポーン向き(i16, センチラジアン)
    //   + サイズ W,H,D(各varint) + セル列(y,x,z順に
    //     0=空 / 1=フル / 2〜9=坂道8方向。坂道は底面セルにだけ書く)
    // ブロック座標は最小値が0になるよう正規化し、スポーンは
    // 正規化後の座標で書く（範囲外スポーンも相対値として保持）。
    // ==========================================
    function writeVarint(out, value) {
        let v = value >>> 0;
        do {
            let b = v & 0x7f;
            v >>>= 7;
            if (v) b |= 0x80;
            out.push(b);
        } while (v);
    }
    function readVarint(bytes, pos) {
        let value = 0, shift = 0;
        while (pos.i < bytes.length) {
            const b = bytes[pos.i++];
            value |= (b & 0x7f) << shift;
            if (!(b & 0x80)) return value >>> 0;
            shift += 7;
            if (shift > 28) break;
        }
        throw new Error('bad varint');
    }
    function writeI32(out, value) {
        const v = value | 0;
        out.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
    }
    function readI32(bytes, pos) {
        if (pos.i + 4 > bytes.length) throw new Error('short data');
        const v = bytes[pos.i] | (bytes[pos.i + 1] << 8) |
            (bytes[pos.i + 2] << 16) | (bytes[pos.i + 3] << 24);
        pos.i += 4;
        return v;
    }
    function utf8Encode(text) {
        return Array.from(new TextEncoder().encode(String(text || '')));
    }
    function utf8Decode(bytes) {
        return new TextDecoder().decode(new Uint8Array(bytes));
    }

    // blocks: Map "x,y,z" -> {type:'full'|'slope', dir}
    // spawn: {x, z, y, angle}（絶対座標、yは半ブロック単位）
    function normalizeBlocks(blocks, spawn) {
        if (!blocks || blocks.size === 0) {
            return {
                size: [0, 0, 0], blocks: [],
                spawn: spawn ? { x: spawn.x | 0, z: spawn.z | 0, y: spawn.y | 0, angle: spawn.angle || 0 }
                    : { x: 0, z: 0, y: 2, angle: 0 },
                origin: { x: 0, y: 0, z: 0 }
            };
        }
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const [key, cell] of blocks) {
            const [x, y, z] = key.split(',').map(Number);
            const top = y + (cell.type === 'slope' ? 2 : 1) - 1;
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (top > maxY) maxY = top;
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
        const list = [];
        for (const [key, cell] of blocks) {
            const [x, y, z] = key.split(',').map(Number);
            const entry = [x - minX, y - minY, z - minZ, cell.type];
            if (cell.type === 'slope') entry.push(cell.dir || 'east');
            list.push(entry);
        }
        list.sort((a, b) => a[1] - b[1] || a[0] - b[0] || a[2] - b[2]);
        return {
            size: [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1],
            blocks: list,
            spawn: spawn
                ? { x: (spawn.x | 0) - minX, z: (spawn.z | 0) - minZ, y: (spawn.y | 0) - minY, angle: spawn.angle || 0 }
                : { x: Math.floor((maxX - minX + 1) / 2), z: Math.floor((maxZ - minZ + 1) / 2), y: maxY - minY + 1, angle: 0 },
            origin: { x: minX, y: minY, z: minZ }
        };
    }

    function encodeRaw(map) {
        // map: {author, blocks(Map), spawn}
        const norm = normalizeBlocks(map.blocks, map.spawn);
        const out = [0x46, 0x47, 0x43, 0x4d, 1]; // 'FGCM' + v1
        let authorText = String(map.author || '');
        let authorBytes = utf8Encode(authorText);
        while (authorBytes.length > 60 && authorText.length > 0) {
            authorText = authorText.slice(0, -1);
            authorBytes = utf8Encode(authorText);
        }
        out.push(authorBytes.length);
        for (const b of authorBytes) out.push(b);
        writeI32(out, norm.spawn.x);
        writeI32(out, norm.spawn.z);
        writeI32(out, norm.spawn.y);
        const centi = Math.round((norm.spawn.angle || 0) * 100);
        out.push(centi & 0xff, (centi >> 8) & 0xff);
        writeVarint(out, norm.size[0]);
        writeVarint(out, norm.size[1]);
        writeVarint(out, norm.size[2]);
        const [W, H, D] = norm.size;
        if (W > 0 && H > 0 && D > 0) {
            const cells = new Uint8Array(W * H * D);
            for (const b of norm.blocks) {
                const idx = (b[1] * W + b[0]) * D + b[2];
                cells[idx] = b[3] === 'slope'
                    ? 2 + Math.max(0, SLOPE_DIRS.indexOf(b[4] || 'east'))
                    : 1;
            }
            for (let i = 0; i < cells.length; i++) out.push(cells[i]);
        }
        return new Uint8Array(out);
    }

    function decodeRaw(bytes) {
        if (!bytes || bytes.length < 6 ||
            bytes[0] !== 0x46 || bytes[1] !== 0x47 || bytes[2] !== 0x43 || bytes[3] !== 0x4d) {
            throw new Error('not a Fall Gras custom map');
        }
        if (bytes[4] !== 1) throw new Error('unsupported version');
        const pos = { i: 5 };
        const authorLen = bytes[pos.i++];
        if (pos.i + authorLen > bytes.length) throw new Error('short author');
        const author = utf8Decode(bytes.slice(pos.i, pos.i + authorLen));
        pos.i += authorLen;
        const spawnX = readI32(bytes, pos);
        const spawnZ = readI32(bytes, pos);
        const spawnY = readI32(bytes, pos);
        if (pos.i + 2 > bytes.length) throw new Error('short spawn');
        let centi = bytes[pos.i] | (bytes[pos.i + 1] << 8);
        if (centi > 32767) centi -= 65536;
        pos.i += 2;
        const W = readVarint(bytes, pos);
        const H = readVarint(bytes, pos);
        const D = readVarint(bytes, pos);
        // 展開爆発対策: セル総数と残りバイト数が一致すること
        const total = W * H * D;
        if (!isFinite(total) || total < 0 || total > 4000000) throw new Error('map too large');
        if (bytes.length - pos.i < total) throw new Error('short cells');
        const blocks = new Map();
        let idx = pos.i;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                for (let z = 0; z < D; z++) {
                    const v = bytes[idx++];
                    if (v === 1) {
                        blocks.set(x + ',' + y + ',' + z, { type: 'full' });
                    } else if (v >= 2 && v <= 9) {
                        blocks.set(x + ',' + y + ',' + z,
                            { type: 'slope', dir: SLOPE_DIRS[v - 2] });
                    }
                }
            }
        }
        return {
            author: author,
            blocks: blocks,
            spawn: { x: spawnX, z: spawnZ, y: spawnY, angle: centi / 100 },
            size: [W, H, D]
        };
    }

    function deflateBytes(raw) {
        if (!window.pako) throw new Error('pako not loaded');
        return window.pako.deflate(raw, { level: 9 });
    }
    function inflateBytes(data) {
        if (!window.pako) throw new Error('pako not loaded');
        return window.pako.inflate(data);
    }
    function encodeMap(map) {
        return deflateBytes(encodeRaw(map));
    }
    function decodeMap(data) {
        return decodeRaw(inflateBytes(data));
    }
    function bytesToBase64(bytes) {
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(bin);
    }
    function base64ToBytes(text) {
        const bin = atob(String(text || ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
    }
    function hashText(text) {
        let h = 0x811c9dc5;
        const s = String(text || '');
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16);
    }

    window.CustomMapCodec = {
        QR_LIMIT: QR_LIMIT,
        SLOPE_DIRS: SLOPE_DIRS,
        encodeRaw: encodeRaw,
        decodeRaw: decodeRaw,
        encodeMap: encodeMap,
        decodeMap: decodeMap,
        normalizeBlocks: normalizeBlocks,
        bytesToBase64: bytesToBase64,
        base64ToBytes: base64ToBytes,
        hashText: hashText,
        loadLib: loadLib,
        ensureLibs: ensureLibs
    };

    // ==========================================
    // 共通ヘルパー
    // ==========================================
    function gameState() { return window.GameState || {}; }
    function myInfo() { return gameState().userInfo || {}; }
    function myName() {
        const info = myInfo();
        return info.name || info.user_name || 'Player';
    }
    function isExternalPlayer() { return !!gameState().isExternal; }
    // ローカルプレイ（クリエイティブを除く）。オリジナルマップは
    // アップロードせず、その場のデータだけで切り替える。
    function isLocalPlay() {
        const s = gameState();
        return !!s.isLocalMode && !s.isCreative;
    }
    function log(html) {
        if (typeof window.addLog === 'function') window.addLog(html, 'sys');
    }
    function escapeHtml(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }
    function blockSize() {
        return typeof window.blockSize === 'number' ? window.blockSize : 4.0;
    }

    // 正規化済みマップを通常プレイ用データとして登録する。
    // 既存のマップ変更申請・プレビュー・リスポーンの仕組みをそのまま使う。
    function registerCustomMap(decoded) {
        const norm = normalizeBlocks(decoded.blocks, decoded.spawn);
        window.MapData_custom = { size: norm.size, blocks: norm.blocks };
        const title = (decoded.author || 'だれか') + 'のオリジナルマップ';
        let entry = (window.MapList || []).find((m) => m.id === 'custom');
        if (!entry) {
            entry = { id: 'custom', title: title, script: '', description: '', spawnGrid: { row: 0, col: 0 } };
            window.MapList.push(entry);
        }
        entry.title = title;
        entry.description = 'プレイヤーが作ったオリジナルマップです。';
        entry.spawnGrid = {
            row: Math.max(0, Math.min(norm.size[0] - 1, norm.spawn.x)),
            col: Math.max(0, Math.min(norm.size[2] - 1, norm.spawn.z))
        };
        entry.spawnAngle = (norm.spawn.angle || 0) + Math.PI;
        entry.spawnYUnits = norm.spawn.y;
        return { entry: entry, norm: norm, title: title };
    }

    // ==========================================
    // QR画像の読み込み（お絵描きバトルと同じ多段スキャン）
    // ==========================================
    function scanQrImage(img) {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const tryDecode = (x, y, w, h) => {
            try {
                const d = ctx.getImageData(x, y, w, h);
                return window.jsQR(d.data, d.width, d.height);
            } catch (e) { return null; }
        };
        let code = tryDecode(0, 0, canvas.width, canvas.height);
        if (!code) code = tryDecode(0, 0, Math.floor(canvas.width * 0.6), canvas.height);
        if (!code) {
            const sCanvas = document.createElement('canvas');
            sCanvas.width = Math.max(1, Math.floor(canvas.width / 2));
            sCanvas.height = Math.max(1, Math.floor(canvas.height / 2));
            const sCtx = sCanvas.getContext('2d', { willReadFrequently: true });
            sCtx.drawImage(canvas, 0, 0, sCanvas.width, sCanvas.height);
            try {
                const d = sCtx.getImageData(0, 0, Math.floor(sCanvas.width * 0.6), sCanvas.height);
                code = window.jsQR(d.data, d.width, d.height);
            } catch (e) { /* 次のエラー表示へ */ }
        }
        return code;
    }

    function loadQrMapFromFile(file) {
        return ensureLibs(['pako', 'jsQR']).then((ok) => {
            if (!ok) throw new Error('QR読み込みの準備ができていません。通信環境を確認してください。');
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = (event) => {
                    const img = new Image();
                    img.onload = () => {
                        try {
                            const code = scanQrImage(img);
                            if (!code || !code.binaryData || code.binaryData.length === 0) {
                                reject(new Error('QRコードが見つかりませんでした。画像がぼやけていないか確認してください。'));
                                return;
                            }
                            const decoded = decodeMap(new Uint8Array(code.binaryData));
                            resolve(decoded);
                        } catch (e) {
                            reject(new Error('マップデータの復元に失敗しました。オリジナルマップのQR画像か確認してください。'));
                        }
                    };
                    img.onerror = () => reject(new Error('画像を読み込めませんでした。'));
                    img.src = event.target.result;
                };
                reader.onerror = () => reject(new Error('ファイルを読み込めませんでした。'));
                reader.readAsDataURL(file);
            });
        });
    }

    function pickQrFile(onDecoded) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.style.display = 'none';
        document.body.appendChild(input);
        input.addEventListener('change', () => {
            const file = input.files && input.files[0];
            document.body.removeChild(input);
            if (!file) return;
            loadQrMapFromFile(file).then(onDecoded).catch((e) => {
                alert(e.message || 'QRの読み込みに失敗しました。');
            });
        });
        input.click();
    }

    // ==========================================
    // 通常部屋: オリジナルマップ申請
    // データ本体はゲーム中のみCloudflareの部屋に載せ、
    // 申請・確定通知には作者名とハッシュだけを流す。
    // ==========================================
    let currentCustomMeta = null; // {author, hash} 確定済みで今いるオリジナルマップ
    let pendingCustomMeta = null; // 申請中・読み込み直後のオリジナルマップ
    let loadedCustomMeta = null;  // MapData_custom に入っているデータのメタ
    let customQrLoaded = false;   // この起動でQRを読み込んだか（選択肢の表示条件）

    function uploadCustomMap(base64, author, retried) {
        const roomId = gameState().currentRoomId;
        if (!roomId) return Promise.reject(new Error('部屋に入っていません。'));
        // 載せる条件は「部屋に自分のGRAVITY接続がある」こと。写真選択等で
        // 接続が落ちていたら、まず再接続してセッションを登録し直す。
        const ensure = (window.ExternalLink && window.ExternalLink.ensureConnected)
            ? window.ExternalLink.ensureConnected(6000, !!retried)
            : Promise.resolve(false);
        return ensure.then(() => fetch(LINK_BASE + '/room/custom-map?room=' + encodeURIComponent(roomId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                uid: String(myInfo().user_id || ''),
                data: base64,
                author: author || ''
            })
        })).then((res) => res.json().catch(() => null).then((data) => ({ status: res.status, data: data })))
        .then(({ status, data }) => {
            if (data && data.ok) return data;
            const code = (data && data.error) || ('http_' + status);
            console.warn('custom-map upload failed:', code);
            // セッションがサーバー側に無い場合は、接続を張り替えて1回だけ再試行
            if (code === 'not_gravity_member' && !retried) {
                return uploadCustomMap(base64, author, true);
            }
            const err = new Error('マップデータをサーバーへ載せられませんでした。');
            err.code = code;
            throw err;
        });
    }
    function fetchCustomMap(meta) {
        const roomId = gameState().currentRoomId;
        if (!roomId) return Promise.reject(new Error('no room'));
        return fetch(LINK_BASE + '/room/custom-map?room=' + encodeURIComponent(roomId))
            .then((res) => res.json().catch(() => null))
            .then((data) => {
                if (!data || !data.ok || !data.data) throw new Error('custom map not found');
                if (meta && meta.hash && data.hash && meta.hash !== data.hash) {
                    throw new Error('custom map hash mismatch');
                }
                return ensureLibs(['pako']).then((ok) => {
                    if (!ok) throw new Error('pako not loaded');
                    const decoded = decodeMap(base64ToBytes(data.data));
                    registerCustomMap(decoded);
                    loadedCustomMeta = { author: decoded.author, hash: data.hash || hashText(data.data) };
                    return decoded;
                });
            });
    }
    function hasCustomData(meta) {
        return !!window.MapData_custom && !!loadedCustomMeta &&
            (!meta || !meta.hash || loadedCustomMeta.hash === meta.hash);
    }

    function setupCustomMapProposal() {
        const mm = window.MapManager;
        if (!mm || mm.__customMapWrapped) return;
        mm.__customMapWrapped = true;

        // 受信側でオリジナルマップ申請が「知らないマップ」として
        // 捨てられないよう、入れ物を先に登録しておく。
        // データが届いたら registerCustomMap が題名などを上書きする。
        // ただし選択画面では、QRを読み込むまで選択肢に出さない。
        // 現在オリジナルマップにいる時と申請ポップアップ表示中だけは、
        // 現在地・申請内容が分かるよう例外的に出す。
        if (typeof mm.selectorList === 'function' && !mm.__customSelectorWrapped) {
            mm.__customSelectorWrapped = true;
            const originalSelectorList = mm.selectorList.bind(mm);
            mm.selectorList = function () {
                const list = originalSelectorList();
                if (this.selectorOptions || customQrLoaded ||
                    this.currentMapId === 'custom' ||
                    (this.currentProposal && this.currentProposal.mapId === 'custom')) {
                    return list;
                }
                return list.filter((m) => m.id !== 'custom');
            };
        }
        if (window.MapList && !window.MapList.some((m) => m.id === 'custom')) {
            window.MapList.push({
                id: 'custom',
                title: 'オリジナルマップ',
                script: '',
                description: '「オリジナルマップを読み込む」からQR画像を選ぶと申請できます。',
                spawnGrid: { row: 0, col: 0 }
            });
        }

        // スポーンの高さも記録通り使う（列の地面に寄せない）
        if (typeof mm.getSpawnPosition === 'function' && !mm.__customSpawnWrapped) {
            mm.__customSpawnWrapped = true;
            const originalSpawn = mm.getSpawnPosition.bind(mm);
            mm.getSpawnPosition = function (mapId) {
                const pos = originalSpawn(mapId);
                if (mapId === 'custom' && pos) {
                    const entry = (window.MapList || []).find((m) => m.id === 'custom');
                    if (entry && typeof entry.spawnYUnits === 'number') {
                        pos.y = entry.spawnYUnits * (blockSize() / 2) + 0.5;
                    }
                }
                return pos;
            };
        }

        // 選択画面の表示（プレビュー・名前・説明）をオリジナルマップへ切り替える
        function selectCustomInSelector() {
            const list = (typeof mm.selectorList === 'function')
                ? mm.selectorList() : (window.MapList || []);
            const idx = list.findIndex((m) => m.id === 'custom');
            if (idx >= 0) {
                mm.listIndex = idx;
                mm.renderCurrentMap();
            }
        }

        // QR読み込み後に選択画面を開き直した場合も、最初は
        // オリジナルマップを選択した状態で出す（1回だけ）。
        if (typeof mm.openSelector === 'function' && !mm.__customOpenWrapped) {
            mm.__customOpenWrapped = true;
            const originalOpenSelector = mm.openSelector.bind(mm);
            mm.openSelector = function (options) {
                originalOpenSelector(options);
                // QR読み込みボタンは通常のマップ変更選択専用。クリエイティブの
                // 既存マップ読み込み（options付き）では出さない。出すと、選んだ
                // QRがクリエイティブへ反映されず、部屋へのアップロードだけが
                // 走ってしまう。
                const loadBtn = document.getElementById('map-load-custom-btn');
                if (loadBtn) {
                    loadBtn.style.display = (!options && !isExternalPlayer() &&
                        !gameState().isCreative) ? '' : 'none';
                }
                if (!options && mm.__customSelectOnOpen && pendingCustomMeta) {
                    mm.__customSelectOnOpen = false;
                    selectCustomInSelector();
                }
            };
        }

        // マップ選択ウィンドウに「読み込む」ボタンを付ける。
        // 申請できるのはGRAVITY側だけなので、Android参加者には出さない。
        const mapWindow = document.getElementById('map-window');
        if (mapWindow && !document.getElementById('map-load-custom-btn')) {
            const btn = document.createElement('button');
            btn.id = 'map-load-custom-btn';
            btn.innerText = '📷 オリジナルマップを読み込む';
            btn.style.cssText = 'width:100%; padding:12px; background:#7b1fa2; color:white;' +
                'font-size:15px; font-weight:bold; border:none; border-radius:8px;' +
                'cursor:pointer; margin-top:10px; box-shadow:0 4px 10px rgba(0,0,0,0.4);';
            const startBtn = document.getElementById('map-start-btn');
            if (startBtn && startBtn.parentNode) {
                startBtn.parentNode.insertBefore(btn, startBtn.nextSibling);
            }
            if (isExternalPlayer()) btn.style.display = 'none';
            btn.addEventListener('click', () => {
                if (isExternalPlayer() || mm.selectorOptions || gameState().isCreative) return;
                pickQrFile((decoded) => {
                    try {
                        const base64 = bytesToBase64(encodeMap(decoded));
                        const meta = { author: decoded.author, hash: hashText(base64) };
                        registerCustomMap(decoded);
                        loadedCustomMeta = meta;
                        pendingCustomMeta = meta;
                        customQrLoaded = true;
                        // 読み込めたことが分かるよう、サーバーへ載せる前でも
                        // 選択画面をオリジナルマップへ切り替える。
                        selectCustomInSelector();
                        mm.__customSelectOnOpen = true;
                        if (isLocalPlay()) {
                            // ローカルプレイでは通信しない。読み込んだ
                            // データだけで「このマップに変更する」から
                            // そのまま切り替えられる。
                            mm.__customPendingUpload = null;
                            mm.__customUploadPromise = null;
                            log('<span style="color:#e1bee7;">' +
                                escapeHtml(decoded.author || 'だれか') +
                                'のオリジナルマップを読み込みました。「このマップに変更する」で切り替えられます。</span>');
                            return;
                        }
                        // サーバーへ載せる処理が失敗しても選択は戻さない。
                        // 写真選択で画面が切り替わった直後は接続が不安定で
                        // 失敗しやすく、選択が戻ると読み込めたか分からなく
                        // なるため。自動で再試行し、それでも駄目なら申請時に
                        // もう一度載せ直す。
                        mm.__customPendingUpload = { base64: base64, author: decoded.author, meta: meta };
                        const tryUpload = (attempt) => uploadCustomMap(base64, decoded.author)
                            .catch((e) => {
                                if (attempt >= 3) throw e;
                                return new Promise((resolve) => setTimeout(resolve, attempt * 1000))
                                    .then(() => tryUpload(attempt + 1));
                            });
                        mm.__customUploadPromise = tryUpload(1).then(() => {
                            mm.__customUploadPromise = null;
                            if (mm.__customPendingUpload && mm.__customPendingUpload.meta === meta) {
                                mm.__customPendingUpload = null;
                            }
                            log('<span style="color:#e1bee7;">' +
                                escapeHtml(decoded.author || 'だれか') +
                                'のオリジナルマップを読み込みました。「このマップに変更する」で申請できます。</span>');
                        }).catch((e) => {
                            mm.__customUploadPromise = null;
                            // 選択はオリジナルマップのまま維持する。
                            // 申請ボタンを押した時に載せ直しを試みる。
                            log('<span style="color:#ffaaaa;">オリジナルマップをサーバーへ載せられませんでした。「このマップに変更する」を押すともう一度試します。</span>');
                        });
                    } catch (e) {
                        alert('マップデータの処理に失敗しました。');
                    }
                });
            });
        }

        // オリジナルマップから別のオリジナルマップへの申請は、既存処理の
        // 「今いるマップと同じIDは申請できない」判定に当たる。申請中だけ
        // 現在マップIDを仮の値にして通し、キャンセルされたら戻す。
        const originalCancel = mm.cancelProposal.bind(mm);
        mm.cancelProposal = function (reason) {
            originalCancel(reason);
            if (mm.__customPrevMapId) {
                mm.currentMapId = mm.__customPrevMapId;
                mm.__customPrevMapId = null;
            }
            // 選択画面を開いたまま他人の申請ポップアップが出ていた場合、
            // listIndexは申請マップを指したままになる。申請が終わると
            // オリジナルマップは選択肢から隠れるため、そのままでは
            // 隠れたはずの選択肢が表示・申請できてしまう。現在地へ戻す。
            const mapWindowEl = document.getElementById('map-window');
            if (mapWindowEl && mapWindowEl.style.display === 'flex' && !mm.selectorOptions) {
                const list = (typeof mm.selectorList === 'function')
                    ? mm.selectorList() : (window.MapList || []);
                const pointed = window.MapList && window.MapList[mm.listIndex];
                if (!pointed || !list.some((m) => m.id === pointed.id)) {
                    const idx = list.findIndex((m) => m.id === mm.currentMapId);
                    mm.listIndex = idx >= 0 ? idx : 0;
                    mm.renderCurrentMap();
                }
            }
        };

        const originalPropose = mm.proposeMapChange.bind(mm);
        mm.proposeMapChange = function () {
            const mapData = window.MapList && window.MapList[mm.listIndex];
            if (mapData && mapData.id === 'custom') {
                if (isExternalPlayer()) return; // 申請はAndroid不可
                if (!pendingCustomMeta && !currentCustomMeta) {
                    alert('先にオリジナルマップを読み込んでください。');
                    return;
                }
                if (isLocalPlay()) {
                    // ローカルではアップロードも接続保証も通らない。
                    // 手元のデータが無い場合は通信で取りに行かず、
                    // QRの読み直しを促す。
                    mm.__customPendingUpload = null;
                    mm.__customUploadPromise = null;
                    if (!hasCustomData(pendingCustomMeta || currentCustomMeta)) {
                        alert('先にオリジナルマップを読み込んでください。');
                        return;
                    }
                }
                // サーバーへ載せ終わる前に申請されても、完了を待ってから
                // 申請する（ボタン自体は押せる状態のまま）。
                if (mm.__customUploadPromise) {
                    mm.__customUploadPromise.then(() => {
                        const cur = window.MapList && window.MapList[mm.listIndex];
                        if (pendingCustomMeta && cur && cur.id === 'custom' &&
                            !mm.currentProposal) {
                            mm.proposeMapChange();
                        }
                    });
                    return;
                }
                // 読み込み時のアップロードが失敗していたら、申請前に
                // 載せ直す。失敗しても選択はオリジナルマップのまま。
                if (mm.__customPendingUpload) {
                    const pending = mm.__customPendingUpload;
                    mm.__customUploadPromise = uploadCustomMap(pending.base64, pending.author)
                        .then(() => {
                            mm.__customUploadPromise = null;
                            if (mm.__customPendingUpload === pending) {
                                mm.__customPendingUpload = null;
                            }
                            const cur = window.MapList && window.MapList[mm.listIndex];
                            if (pendingCustomMeta && cur && cur.id === 'custom' &&
                                !mm.currentProposal) {
                                mm.proposeMapChange();
                            }
                        }).catch((e) => {
                            mm.__customUploadPromise = null;
                            alert(e.message);
                        });
                    return;
                }
                mm.__proposingCustomMeta = pendingCustomMeta || currentCustomMeta;
                if (mm.currentMapId === 'custom' && currentCustomMeta &&
                    mm.__proposingCustomMeta.hash !== currentCustomMeta.hash) {
                    mm.__customPrevMapId = 'custom';
                    mm.currentMapId = 'custom_prev';
                }
            } else {
                mm.__proposingCustomMeta = null;
            }
            originalPropose();
            if (!mm.currentProposal && mm.__customPrevMapId) {
                mm.currentMapId = mm.__customPrevMapId;
                mm.__customPrevMapId = null;
            }
            if (mm.currentProposal && mm.__proposingCustomMeta) {
                mm.currentProposal.custom = mm.__proposingCustomMeta;
                // 申請メッセージは既に送られているため、メタ情報だけ追送する。
                // 受信側はこれでデータ取得を始める（投票自体は通常通り）。
                // ローカルプレイでは追送自体を行わない。
                if (!isLocalPlay() && window.MultiplayerManager) {
                    window.MultiplayerManager.sendData({
                        type: 'map_custom_meta',
                        custom: mm.__proposingCustomMeta,
                        timestamp: mm.currentProposal.timestamp
                    });
                }
                // 1人部屋では即確定するので、その場合も現在メタを確定させる
                if (mm.currentMapId === 'custom') {
                    currentCustomMeta = mm.__proposingCustomMeta;
                }
            }
        };

        const originalReceive = mm.receiveProposal.bind(mm);
        mm.receiveProposal = function (proposal) {
            if (proposal && proposal.mapId === 'custom') {
                const meta = proposal.custom || pendingCustomMeta;
                const receive = () => {
                    if (mm.currentMapId === 'custom' && meta && currentCustomMeta &&
                        meta.hash !== currentCustomMeta.hash) {
                        mm.__customPrevMapId = 'custom';
                        mm.currentMapId = 'custom_prev';
                    }
                    originalReceive(proposal);
                    if (!mm.currentProposal && mm.__customPrevMapId) {
                        mm.currentMapId = mm.__customPrevMapId;
                        mm.__customPrevMapId = null;
                    }
                };
                if (meta && !hasCustomData(meta)) {
                    fetchCustomMap(meta).then(receive)
                        .catch(receive); // 投票は進め、確定時に再取得する
                    return;
                }
                receive();
                return;
            }
            originalReceive(proposal);
        };

        const originalExecute = mm.executeMapChange.bind(mm);
        mm.executeMapChange = function (mapId, options) {
            if (mapId === 'custom') {
                const meta = (mm.currentProposal && mm.currentProposal.custom) ||
                    pendingCustomMeta || currentCustomMeta;
                if (meta && !hasCustomData(meta)) {
                    fetchCustomMap(meta).then(() => {
                        currentCustomMeta = meta;
                        originalExecute(mapId, options);
                    }).catch(() => {
                        log('<span style="color:#ffaaaa;">オリジナルマップのデータを受け取れませんでした。</span>');
                    });
                    return;
                }
                if (meta) currentCustomMeta = meta;
                mm.__customPrevMapId = null;
            }
            originalExecute(mapId, options);
        };

        const originalHandle = mm.handleNetworkMessage.bind(mm);
        mm.handleNetworkMessage = function (msg) {
            if (msg && msg.type === 'map_custom_meta' && msg.custom) {
                pendingCustomMeta = msg.custom;
                if (mm.currentProposal && mm.currentProposal.mapId === 'custom') {
                    mm.currentProposal.custom = msg.custom;
                }
                if (!hasCustomData(msg.custom)) {
                    fetchCustomMap(msg.custom).then(() => {
                        if (mm.state === 'PROPOSING' && mm.currentProposal &&
                            mm.currentProposal.mapId === 'custom') {
                            mm.showMapProposalPopup();
                        }
                    }).catch(() => { /* 確定時に再取得を試みる */ });
                }
                return;
            }
            if (msg && msg.type === 'map_sync_current' && msg.mapId === 'custom' && msg.custom) {
                pendingCustomMeta = msg.custom;
                const follow = () => {
                    if (mm.currentMapId === 'custom' && currentCustomMeta &&
                        msg.custom.hash !== currentCustomMeta.hash &&
                        !(window.MultiplayerManager && window.MultiplayerManager.isSyncing)) {
                        // 同じcustom IDでも別マップなら確定通知で切り替える
                        mm.currentMapId = 'custom_prev';
                    }
                    currentCustomMeta = msg.custom;
                    originalHandle(msg);
                };
                if (!hasCustomData(msg.custom)) {
                    fetchCustomMap(msg.custom).then(follow)
                        .catch(() => {
                            log('<span style="color:#ffaaaa;">オリジナルマップのデータを受け取れませんでした。</span>');
                        });
                    return;
                }
                follow();
                return;
            }
            originalHandle(msg);
        };
    }

    // pos_req応答のmap_sync_currentにオリジナルマップ情報を載せるため、
    // 送信を包んでメタ情報を付ける（world.js本体は書き換えない）。
    function wrapCustomSyncSend() {
        const mm = window.MultiplayerManager;
        if (!mm || mm.__customSyncWrapped) return;
        mm.__customSyncWrapped = true;
        const originalSend = mm.sendData.bind(mm);
        mm.sendData = function (data) {
            if (data && data.type === 'map_sync_current' && data.mapId === 'custom' &&
                !data.custom && currentCustomMeta) {
                data = Object.assign({}, data, { custom: currentCustomMeta });
            }
            if (data && data.type === 'map_propose' && data.proposal &&
                data.proposal.mapId === 'custom' && !data.proposal.custom) {
                const meta = (window.MapManager && window.MapManager.__proposingCustomMeta) ||
                    pendingCustomMeta || currentCustomMeta;
                if (meta) {
                    data = Object.assign({}, data, {
                        proposal: Object.assign({}, data.proposal, { custom: meta })
                    });
                }
            }
            originalSend(data);
        };
    }

    // ==========================================
    // クリエイティブモード本体
    // ==========================================
    const Creative = {
        active: false,
        blocks: new Map(),
        author: '',
        authorPortrait: '',
        authorIcon: '',
        isGravityAuthor: false,
        spawn: null, // {x,z,y,angle} 絶対座標
        tool: 'empty', // empty/delete/full/slope
        slopeDir: 'east',
        fly: true,
        cameraPitch: 0,
        controlMode: 'move', // 'move'=ドラッグで移動 / 'camera'=ドラッグでカメラ・向き
        origin: { x: 0, y: 0, z: 0 },
        size: [0, 0, 0],
        compressedSize: 0,
        ws: null,
        roomId: null,
        isHost: false,
        externalCount: null, // 共同編集の外部参加者数(Worker通知)。ホストは0人の間送信を止める
        inviteUrl: null,
        gotRemoteState: false,
        saveTimer: null,
        gaugeTimer: null,
        meshTimer: null
    };
    window.CreativeMode = Creative;

    function creativeEntry() {
        return window.__creativeEntry || null;
    }
    function isCreative() {
        return Creative.active;
    }

    function cellKey(x, y, z) { return x + ',' + y + ',' + z; }

    function setCell(x, y, z, type, dir, broadcast) {
        // 占める範囲と重なる既存ブロックは置き換える（setBlockと同じ考え方）
        const removeAt = (rx, ry, rz) => Creative.blocks.delete(cellKey(rx, ry, rz));
        if (!type) {
            if (!removeAt(x, y, z)) {
                const below = Creative.blocks.get(cellKey(x, y - 1, z));
                if (below && below.type === 'slope') removeAt(x, y - 1, z);
            }
        } else {
            const below = Creative.blocks.get(cellKey(x, y - 1, z));
            if (below && below.type === 'slope') removeAt(x, y - 1, z);
            const height = type === 'slope' ? 2 : 1;
            for (let i = 0; i < height; i++) removeAt(x, y + i, z);
            Creative.blocks.set(cellKey(x, y, z),
                type === 'slope' ? { type: 'slope', dir: dir || 'east' } : { type: 'full' });
        }
        scheduleMeshRebuild();
        scheduleGaugeUpdate();
        scheduleWorkSave();
        if (broadcast) {
            sendCreative({ type: 'creative_edit', x: x, y: y, z: z, blockType: type || null, dir: dir || null });
        }
    }

    function rebuildCreativeMesh() {
        const norm = normalizeBlocks(Creative.blocks, Creative.spawn);
        const prevOrigin = Creative.origin;
        const prevSize = Creative.size;
        Creative.origin = norm.origin;
        Creative.size = norm.size;
        window.MapData_custom = { size: norm.size, blocks: norm.blocks };
        if (window.MapGenerator) {
            window.MapGenerator.rawMapData = window.MapData_custom;
            window.MapGenerator._version++;
        }
        if (window.mapMesh && typeof scene !== 'undefined' && scene) {
            scene.remove(window.mapMesh);
            if (window.mapMesh.geometry) window.mapMesh.geometry.dispose();
            const material = window.mapMesh.material;
            if (Array.isArray(material)) material.forEach((m) => { if (m) m.dispose(); });
            else if (material) material.dispose();
            window.mapMesh = null;
        }
        if (norm.size[0] > 0 && typeof scene !== 'undefined' && scene && window.MapGenerator) {
            window.mapMesh = window.MapGenerator.createMesh();
            scene.add(window.mapMesh);
        }
        // 原点（最小座標）やサイズが変わるとワールド座標の基準がずれるため、
        // 自分と他プレイヤーの表示位置を同じだけずらして見た目を保つ。
        const bs = blockSize();
        const dx = ((prevOrigin.x - norm.origin.x) - (prevSize[0] - norm.size[0]) / 2) * bs;
        const dz = ((prevOrigin.z - norm.origin.z) - (prevSize[2] - norm.size[2]) / 2) * bs;
        const dy = (prevOrigin.y - norm.origin.y) * (bs / 2);
        if ((dx || dy || dz) && typeof player !== 'undefined' && player) {
            player.position.x += dx;
            player.position.y += dy;
            player.position.z += dz;
            const others = window.MultiplayerManager && window.MultiplayerManager.otherPlayers;
            if (others) {
                for (const id in others) {
                    const p = others[id];
                    if (p.mesh) { p.mesh.position.x += dx; p.mesh.position.y += dy; p.mesh.position.z += dz; }
                    if (p.targetPos) { p.targetPos.x += dx; p.targetPos.y += dy; p.targetPos.z += dz; }
                }
            }
        }
        updateSpawnMarker();
    }
    function scheduleMeshRebuild() {
        if (Creative.meshTimer) return;
        Creative.meshTimer = setTimeout(() => {
            Creative.meshTimer = null;
            rebuildCreativeMesh();
        }, 30);
    }

    function currentMapObject() {
        return { author: Creative.author, blocks: Creative.blocks, spawn: Creative.spawn };
    }
    function updateGauge() {
        const el = document.getElementById('creative-gauge-text');
        const bar = document.getElementById('creative-gauge-bar');
        const saveBtn = document.getElementById('creative-save-btn');
        if (!window.pako) {
            if (el) el.innerText = '容量: 計算中…';
            return;
        }
        try {
            Creative.compressedSize = encodeMap(currentMapObject()).length;
        } catch (e) {
            Creative.compressedSize = 0;
        }
        const over = Creative.compressedSize > QR_LIMIT;
        if (el) {
            el.innerText = '容量 ' + Creative.compressedSize + ' / ' + QR_LIMIT + ' バイト' +
                (over ? '（超過中はQR保存できません）' : '');
            el.style.color = over ? '#ff6666' : '#ffffff';
        }
        if (bar) {
            bar.style.width = Math.min(100, Creative.compressedSize / QR_LIMIT * 100) + '%';
            bar.style.background = over ? '#f44336' : '#4CAF50';
        }
        if (saveBtn) {
            const canSave = !over && Creative.blocks.size > 0 && !!Creative.author;
            saveBtn.disabled = !canSave;
            saveBtn.style.opacity = canSave ? '1' : '0.45';
        }
    }
    function scheduleGaugeUpdate() {
        if (Creative.gaugeTimer) clearTimeout(Creative.gaugeTimer);
        Creative.gaugeTimer = setTimeout(updateGauge, 250);
    }

    function saveWorkToStorage() {
        // 作業中データは一応localStorageへ。GRAVITYではアプリを閉じると
        // 消える想定で、うっかり戻った時の保険として使う。
        try {
            if (!window.pako || Creative.blocks.size === 0) return;
            const base64 = bytesToBase64(encodeMap(currentMapObject()));
            if (base64.length > 400000) return;
            localStorage.setItem(WORK_STORAGE_KEY, JSON.stringify({
                data: base64,
                authorPortrait: Creative.authorPortrait || '',
                authorIcon: Creative.authorIcon || '',
                savedAt: Date.now()
            }));
        } catch (e) { /* 保存できなくても作業は続く */ }
    }
    function scheduleWorkSave() {
        if (Creative.saveTimer) clearTimeout(Creative.saveTimer);
        Creative.saveTimer = setTimeout(saveWorkToStorage, 800);
    }
    function loadWorkFromStorage() {
        try {
            const text = localStorage.getItem(WORK_STORAGE_KEY);
            if (!text) return null;
            const saved = JSON.parse(text);
            if (!saved || !saved.data) return null;
            return saved;
        } catch (e) { return null; }
    }
    function clearWorkStorage() {
        try { localStorage.removeItem(WORK_STORAGE_KEY); } catch (e) { /* 無視 */ }
    }

    function applyDecodedMap(decoded, authorPortrait, authorIcon) {
        Creative.blocks = new Map(decoded.blocks);
        Creative.author = decoded.author || Creative.author;
        if (authorPortrait !== undefined) Creative.authorPortrait = authorPortrait || '';
        if (authorIcon !== undefined) Creative.authorIcon = authorIcon || '';
        Creative.spawn = decoded.spawn
            ? { x: decoded.spawn.x, z: decoded.spawn.z, y: decoded.spawn.y, angle: decoded.spawn.angle || 0 }
            : null;
        rebuildCreativeMesh();
        updateGauge();
        scheduleWorkSave();
        movePlayerToSpawn();
    }

    function movePlayerToSpawn() {
        if (typeof player === 'undefined' || !player) return;
        const bs = blockSize();
        if (Creative.blocks.size === 0 || !Creative.spawn) {
            player.position.set(0, 20, 0);
            return;
        }
        const norm = normalizeBlocks(Creative.blocks, Creative.spawn);
        const px = (norm.spawn.x - norm.size[0] / 2 + 0.5) * bs;
        const pz = (norm.spawn.z - norm.size[2] / 2 + 0.5) * bs;
        const py = norm.spawn.y * (bs / 2) + 0.5;
        player.position.set(px, py, pz);
        if (window.mainContext) {
            window.mainContext.cameraAngle = (norm.spawn.angle || 0) + Math.PI;
            window.mainContext.currentFacingAngle = norm.spawn.angle || 0;
        }
        if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
    }

    // 落下リスポーンは旗（スポーン設定地点）へ。旗未設定・ブロックなしの時は
    // movePlayerToSpawnの既定（0,20,0）へ戻す。歩行・飛行どちらでも同じ。
    function wrapCreativeRespawn() {
        if (!window.MapManager || window.MapManager.__creativeRespawnWrapped) return;
        window.MapManager.__creativeRespawnWrapped = true;
        const original = window.MapManager.respawnPlayer;
        window.MapManager.respawnPlayer = function () {
            if (!isCreative()) return original.apply(this, arguments);
            movePlayerToSpawn();
            if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
            if (typeof window.setIsJumping === 'function') window.setIsJumping(true);
            if (window.MultiplayerManager &&
                typeof window.MultiplayerManager.forceSendPos === 'function') {
                window.MultiplayerManager.forceSendPos();
            }
        };
        // 飛行（観戦扱い）は通常の落下判定を通らずy=-30で高さだけ戻されるため、
        // クリエイティブ中は落下を監視して旗地点へ戻す。歩行も同じ経路で統一。
        if (!window.__creativeFallWatch) {
            window.__creativeFallWatch = setInterval(() => {
                if (!isCreative()) return;
                if (typeof player === 'undefined' || !player) return;
                if (player.position.y < -20) {
                    window.MapManager.respawnPlayer();
                }
            }, 100);
        }
    }

    let spawnMarker = null;
    function updateSpawnMarker() {
        if (typeof scene === 'undefined' || !scene || typeof THREE === 'undefined') return;
        if (spawnMarker) {
            scene.remove(spawnMarker);
            spawnMarker = null;
        }
        if (!Creative.spawn || Creative.blocks.size === 0) return;
        const bs = blockSize();
        const norm = normalizeBlocks(Creative.blocks, Creative.spawn);
        const group = new THREE.Group();
        const pole = new THREE.Mesh(
            new THREE.CylinderGeometry(0.12, 0.12, 3.2, 8),
            new THREE.MeshBasicMaterial({ color: 0xffffff }));
        pole.position.y = 1.6;
        const flag = new THREE.Mesh(
            new THREE.BoxGeometry(1.4, 0.9, 0.08),
            new THREE.MeshBasicMaterial({ color: 0xffcc00 }));
        flag.position.set(0.75, 2.7, 0);
        group.add(pole);
        group.add(flag);
        group.position.set(
            (norm.spawn.x - norm.size[0] / 2 + 0.5) * bs,
            norm.spawn.y * (bs / 2),
            (norm.spawn.z - norm.size[2] / 2 + 0.5) * bs);
        group.rotation.y = norm.spawn.angle || 0;
        scene.add(group);
        spawnMarker = group;
    }

    function createFlat(width, depth) {
        const w = Math.max(1, Math.floor(width) || 30);
        const d = Math.max(1, Math.floor(depth) || 30);
        Creative.blocks = new Map();
        // 厚さ1ブロック = 半ブロック2段
        for (let x = 0; x < w; x++) {
            for (let z = 0; z < d; z++) {
                Creative.blocks.set(cellKey(x, 0, z), { type: 'full' });
                Creative.blocks.set(cellKey(x, 1, z), { type: 'full' });
            }
        }
        Creative.spawn = { x: Math.floor(w / 2), z: Math.floor(d / 2), y: 2, angle: 0 };
        rebuildCreativeMesh();
        updateGauge();
        scheduleWorkSave();
        movePlayerToSpawn();
        broadcastCreativeState(true);
    }

    // ==========================================
    // 複数人クリエイト（Cloudflareアドレス共有）
    // ホスト（GRAVITYで作業している最初の1人）がrole=gravityで接続して
    // 部屋を作り、招待された人はrole=externalで入る。全員編集可。
    // 編集は置いた人側で即時反映して共有する（ホストなし・緩い同期）。
    // ==========================================
    function sendCreative(data) {
        // 消費削減: ホスト(GRAVITY側)は外部編集者がいない間、位置・編集等の
        // 送信を止める(ハートビートは維持)。入ってきたら状態を送り直す。
        // ゲスト(外部側)は常時送る。溜めもしない(状態は入室時に送り直す)。
        if (Creative.isHost && !(Creative.externalCount > 0)) return;
        if (Creative.ws && Creative.ws.readyState === WebSocket.OPEN) {
            try { Creative.ws.send(JSON.stringify({ kind: 'game', data: data })); } catch (e) { /* 無視 */ }
        }
    }
    function setCreativeExternalCount(count) {
        if (typeof count !== 'number' || !isFinite(count) || count < 0) return;
        const prev = Creative.externalCount;
        Creative.externalCount = Math.floor(count);
        if (Creative.isHost && (prev === null || prev === 0) && Creative.externalCount > 0) {
            // 外部編集者が入ってきた: 現在のマップ状態と自分の位置を送る
            broadcastCreativeState();
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
        }
    }
    function broadcastCreativeState(force) {
        if (!Creative.ws || Creative.blocks.size === 0) return;
        ensureLibs(['pako']).then((ok) => {
            if (!ok) return;
            try {
                sendCreative({
                    type: 'creative_state',
                    force: !!force,
                    data: bytesToBase64(encodeMap(currentMapObject())),
                    authorPortrait: Creative.authorPortrait || '',
                    authorIcon: Creative.authorIcon || ''
                });
            } catch (e) { /* 無視 */ }
        });
    }
    function connectCreativeRoom(roomId, asHost) {
        Creative.roomId = roomId;
        Creative.isHost = !!asHost;
        Creative.externalCount = null;
        const info = myInfo();
        const params = new URLSearchParams();
        params.set('role', asHost ? 'gravity' : 'external');
        params.set('room', roomId);
        params.set('uid', String(info.user_id || 'creative_' + Math.random().toString(36).slice(2, 10)));
        params.set('name', myName());
        if (info.portrait) params.set('portrait', info.portrait);
        if (info.icon) params.set('icon', info.icon);
        let socket;
        try {
            socket = new WebSocket(LINK_WS + '?' + params.toString());
        } catch (e) {
            log('<span style="color:#ffaaaa;">マルチプレイに接続できませんでした。</span>');
            return;
        }
        Creative.ws = socket;
        Creative.welcomed = false;
        let heartbeat = null;
        socket.addEventListener('open', () => {
            heartbeat = setInterval(() => {
                if (socket.readyState === WebSocket.OPEN) {
                    try { socket.send(JSON.stringify({ kind: 'ping' })); } catch (e) { /* 無視 */ }
                }
            }, 10000);
            if (!asHost) {
                sendCreative({ type: 'creative_state_request' });
            }
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
        });
        socket.addEventListener('message', (event) => {
            let msg;
            try { msg = JSON.parse(event.data); } catch (e) { return; }
            if (!msg || typeof msg !== 'object') return;
            handleCreativeLinkMessage(msg);
        });
        socket.addEventListener('close', () => {
            if (heartbeat) clearInterval(heartbeat);
            if (Creative.ws === socket) Creative.ws = null;
            // 入室前に切れた場合、無料枠超過ならその旨を表示する
            // (共同編集は元々自動再接続しないので、表示だけ出す)。
            if (!Creative.welcomed && window.LinkQuota) {
                window.LinkQuota.check().then((quota) => {
                    if (quota) {
                        log('<span style="color:#ffcc88;">' + window.LinkQuota.MESSAGE + '</span>');
                    }
                }).catch(() => {});
            }
        });
        socket.addEventListener('error', () => { try { socket.close(); } catch (e) { /* 無視 */ } });
        window.addEventListener('pagehide', () => {
            try { socket.close(); } catch (e) { /* 無視 */ }
        });
    }
    function handleCreativeLinkMessage(msg) {
        if (msg.kind === 'welcome') {
            Creative.welcomed = true;
            (msg.roster || []).forEach((user) => addCreativeRemotePlayer(user));
            if (typeof msg.externalCount === 'number') {
                setCreativeExternalCount(msg.externalCount);
            } else {
                setCreativeExternalCount((msg.roster || []).filter((u) => u.role === 'external').length);
            }
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
            if (!Creative.isHost) sendCreative({ type: 'creative_state_request' });
            return;
        }
        if (msg.kind === 'external_count') {
            setCreativeExternalCount(msg.count);
            return;
        }
        if (msg.kind === 'join') {
            addCreativeRemotePlayer(msg.user);
            if (msg.user) log('<span style="color:#aaffaa;">[入室] ' + escapeHtml(msg.user.name || '誰か') + ' が参加しました。</span>');
            broadcastCreativeState();
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
            return;
        }
        if (msg.kind === 'leave') {
            if (msg.user && window.MultiplayerManager) {
                window.MultiplayerManager.removePlayer({ user_id: msg.user.uid });
                log('<span style="color:#ffaaaa;">[退室] ' + escapeHtml(msg.user.name || '誰か') + ' が退出しました。</span>');
            }
            return;
        }
        if (msg.kind === 'closed') {
            log('<span style="color:#ffaaaa;">部屋が閉じました。</span>');
            return;
        }
        if (msg.kind !== 'game' || !msg.data || typeof msg.data.type !== 'string') return;
        const data = msg.data;
        if (data.type === 'creative_edit') {
            if ([data.x, data.y, data.z].every((v) => typeof v === 'number' && isFinite(v))) {
                setCell(data.x | 0, data.y | 0, data.z | 0,
                    data.blockType === 'full' || data.blockType === 'slope' ? data.blockType : null,
                    data.dir, false);
            }
            return;
        }
        if (data.type === 'creative_spawn') {
            if (data.spawn) {
                Creative.spawn = data.spawn;
                updateSpawnMarker();
                scheduleGaugeUpdate();
                scheduleWorkSave();
            }
            return;
        }
        if (data.type === 'creative_state_request') {
            broadcastCreativeState();
            return;
        }
        if (data.type === 'creative_state') {
            if (!data.force && Creative.gotRemoteState && Creative.blocks.size > 0) return;
            ensureLibs(['pako']).then((ok) => {
                if (!ok) return;
                try {
                    const decoded = decodeMap(base64ToBytes(data.data));
                    Creative.gotRemoteState = true;
                    applyDecodedMap(decoded, data.authorPortrait, data.authorIcon);
                    log('<span style="color:#e1bee7;">' + escapeHtml(decoded.author || 'だれか') +
                        'のオリジナルマップを共同編集中です。</span>');
                } catch (e) { /* 壊れた状態は無視 */ }
            });
            return;
        }
        // 移動・チャット等は通常のマルチプレイ処理へ流す
        if (data.type === 'mg_spectator' || data.type.startsWith('mg_') ||
            data.type.startsWith('item_') || data.type.startsWith('map_')) return;
        if (typeof window.onMultiplayerMessage === 'function') {
            window.onMultiplayerMessage({
                type: 'aitools_game_sendmsg',
                data: {
                    user_id: msg.from,
                    user_name: msg.name,
                    msg_data: JSON.stringify(data)
                }
            });
        }
    }
    function addCreativeRemotePlayer(user) {
        if (!user || user.uid == null) return;
        if (String(user.uid) === String(myInfo().user_id)) return;
        if (window.MultiplayerManager) {
            window.MultiplayerManager.addPlayer({
                user_id: user.uid,
                user_name: user.name || 'Player',
                portrait: user.portrait || '',
                icon: user.icon || '',
                isExternal: user.role === 'external'
            });
        }
    }
    function startMultiCreate() {
        if (Creative.ws) {
            showInviteAddress();
            return;
        }
        if (!Creative.isGravityAuthor) {
            alert('マルチプレイ申請（共同クリエイトの部屋作り）はGRAVITY側から行ってください。招待アドレスを受け取った人は、そのアドレスから参加できます。');
            return;
        }
        const roomId = 'creative-' + Math.random().toString(36).slice(2, 10) +
            Date.now().toString(36);
        connectCreativeRoom(roomId, true);
        Creative.inviteUrl = buildCreativeInviteUrl(roomId);
        showInviteAddress();
    }
    function buildCreativeInviteUrl(roomId) {
        if (typeof window.buildInviteUrl === 'function') {
            const base = window.buildInviteUrl(roomId);
            if (base) return base.replace('?room=', '?creative=');
        }
        return 'https://namnam2727.github.io/Fall_Gra/?creative=' + encodeURIComponent(roomId);
    }
    function showInviteAddress() {
        const url = Creative.inviteUrl || buildCreativeInviteUrl(Creative.roomId);
        Creative.inviteUrl = url;
        showCreativeDialog(
            '<div style="font-size:16px;font-weight:bold;margin-bottom:10px;">マルチプレイ申請</div>' +
            '<div style="font-size:13px;line-height:1.6;margin-bottom:10px;">' +
            'このアドレスを送ると、招待された人が同じマップを一緒に作れます（全員編集できます）。</div>' +
            '<div style="font-size:12px;word-break:break-all;background:rgba(0,0,0,0.5);' +
            'padding:10px;border-radius:8px;margin-bottom:12px;">' + escapeHtml(url) + '</div>' +
            '<button id="creative-invite-copy" class="creative-dialog-btn">アドレスをコピー</button>' +
            '<button id="creative-dialog-close" class="creative-dialog-btn secondary">閉じる</button>');
        const copyBtn = document.getElementById('creative-invite-copy');
        if (copyBtn) copyBtn.addEventListener('click', () => {
            copyText(url, copyBtn);
        });
        bindDialogClose();
    }
    function copyText(text, btn) {
        const done = () => {
            if (btn) {
                const original = btn.innerText;
                btn.innerText = 'コピー完了!';
                setTimeout(() => { btn.innerText = original; }, 2000);
            }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
        } else {
            fallbackCopy(text, done);
        }
    }
    function fallbackCopy(text, done) {
        const textArea = document.createElement('textarea');
        textArea.value = text;
        textArea.style.position = 'fixed';
        textArea.style.left = '-9999px';
        document.body.appendChild(textArea);
        textArea.focus();
        textArea.select();
        try { document.execCommand('copy'); done(); } catch (e) { /* 手で写してもらう */ }
        document.body.removeChild(textArea);
    }

    // クリエイティブ中の送信はCloudflare直結へ。観戦（飛行）通知や
    // ミニゲーム・アイテム系は送らない。
    function wrapCreativeSend() {
        const mm = window.MultiplayerManager;
        if (!mm || mm.__creativeWrapped) return;
        mm.__creativeWrapped = true;
        const originalSend = mm.sendData.bind(mm);
        mm.sendData = function (data) {
            if (!isCreative()) {
                originalSend(data);
                return;
            }
            if (!data || typeof data.type !== 'string') return;
            if (data.type === 'mg_spectator' || data.type.startsWith('mg_') ||
                data.type.startsWith('item_') || data.type.startsWith('map_')) return;
            sendCreative(data);
        };
        // 飛行中は通常の位置送信が止まるため、定期的に自分の位置を送る
        setInterval(() => {
            if (!isCreative() || !Creative.ws) return;
            if (typeof player === 'undefined' || !player) return;
            sendCreative({
                type: 'move',
                x: player.position.x, y: player.position.y, z: player.position.z,
                qx: player.quaternion.x, qy: player.quaternion.y,
                qz: player.quaternion.z, qw: player.quaternion.w,
                vx: 0, vz: 0, vy: 0, air: Creative.fly,
                gy: player.position.y, timestamp: Date.now()
            });
        }, 200);
    }

    // ==========================================
    // クリエイティブUI
    // ==========================================
    function showCreativeDialog(html) {
        let overlay = document.getElementById('creative-dialog');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'creative-dialog';
            const topExclusion = window.innerHeight >= 812 ? 98 : 74;
            overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;' +
                'background:rgba(0,0,0,0.7);display:flex;justify-content:center;align-items:center;' +
                'box-sizing:border-box;padding:' + (topExclusion + 8) + 'px 0 8px;' +
                'z-index:5000;pointer-events:auto;font-family:sans-serif;';
            document.body.appendChild(overlay);
        }
        overlay.innerHTML = '<div style="width:90%;max-width:420px;max-height:100%;overflow-y:auto;' +
            'background:rgba(20,20,30,0.97);border:3px solid #ffcc00;border-radius:12px;' +
            'padding:12px 16px;color:white;box-sizing:border-box;">' + html + '</div>';
        overlay.style.display = 'flex';
        overlay.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });
        overlay.addEventListener('mousedown', (e) => e.stopPropagation());
        return overlay;
    }
    function closeCreativeDialog() {
        const overlay = document.getElementById('creative-dialog');
        if (overlay) overlay.style.display = 'none';
    }
    function bindDialogClose() {
        const btn = document.getElementById('creative-dialog-close');
        if (btn) btn.addEventListener('click', closeCreativeDialog);
    }

    function toolLabel() {
        if (Creative.tool === 'empty') return '✋';
        if (Creative.tool === 'delete') return '🧹';
        if (Creative.tool === 'full') return '🧱';
        if (Creative.tool === 'slope') return SLOPE_ARROWS[Creative.slopeDir] || '◣';
        return '✋';
    }

    // スロット／選択パネルの3D表示。実際に置かれるブロック（フル=
    // 半ブロック高、坂道=1ブロック高で登り方向へ上がる。world.jsの
    // _slopeCornerUnitsと同じ角の高さ）を、カメラの向き基準で小さな
    // canvasに描く。坂道の登り方向はパネルで選んだ絶対方向のままで、
    // カメラを回すと見え方が回る（キャラの向きには追随しない）。
    // 向きの約束: カメラ前方ベクトルは (-sin cameraAngle, -cos cameraAngle)
    // （world.jsの camForward）。投影関数は前方=(sin a, cos a) の a を
    // 受けるため、a = cameraAngle + PI を渡す。
    // 画面右ベクトルは前方×上 = (-cos a, sin a)。
    const SLOT_SLOPE_VECTORS = {
        east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1],
        northeast: [1, -1], northwest: [-1, -1],
        southeast: [1, 1], southwest: [-1, 1]
    };
    let slotDrawnKey = '';
    function slotCameraAngle() {
        const c = window.mainContext ? window.mainContext.cameraAngle : 0;
        return (typeof c === 'number' && isFinite(c) ? c : 0) + Math.PI;
    }
    function slotCameraElev() {
        // カメラの見上げ/見下ろしも見え方へ反映（上を向くほど低く見る）
        const pitch = typeof Creative.cameraPitch === 'number' &&
            isFinite(Creative.cameraPitch) ? Creative.cameraPitch : 0;
        return Math.max(0.12, Math.min(1.1, 0.62 - pitch * 0.5));
    }
    // ブロック形状を画面座標へ投影した面の一覧を返す（描画と検証で共用）。
    // 座標はブロック幅1を基準にした相対値。uphillは坂道の登り方向の
    // 画面ベクトル（フルブロックではnull）。
    function slotBlockProjection(tool, slopeDir, facing, elev) {
        const fwd = [Math.sin(facing), Math.cos(facing)];
        const right = [-Math.cos(facing), Math.sin(facing)];
        if (typeof elev !== 'number' || !isFinite(elev)) elev = 0.62; // 見下ろし角（rad）
        const project = (x, y, z) => {
            const sx = x * right[0] + z * right[1];
            const depth = x * fwd[0] + z * fwd[1]; // 奥ほど大きい
            return {
                x: sx,
                y: -(y * Math.cos(elev) + depth * Math.sin(elev)),
                depth: depth
            };
        };
        const d = SLOT_SLOPE_VECTORS[slopeDir] || [1, 0];
        const denom = Math.abs(d[0]) + Math.abs(d[1]);
        // 四隅: (-x,-z) (x,-z) (x,z) (-x,z)。world.jsと同じ並び
        const cornerXZ = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
        const topHeights = cornerXZ.map(([cx, cz]) => tool === 'slope'
            ? (1 + (d[0] * cx + d[1] * cz) / denom) / 2
            : 0.5);
        const top = cornerXZ.map(([cx, cz], i) =>
            project(cx * 0.5, topHeights[i] - 0.35, cz * 0.5));
        const bot = cornerXZ.map(([cx, cz]) =>
            project(cx * 0.5, -0.35, cz * 0.5));
        const faces = [];
        const addFace = (pts, kind, normal, uv) => {
            // 高さ0の辺だけの面（坂道の低い側）は描かない
            let area = 0;
            for (let i = 0; i < pts.length; i++) {
                const p = pts[i], q = pts[(i + 1) % pts.length];
                area += p.x * q.y - q.x * p.y;
            }
            if (Math.abs(area) < 0.001) return;
            faces.push({
                pts: pts, kind: kind, normal: normal, uv: uv,
                depth: pts.reduce((s, p) => s + p.depth, 0) / pts.length
            });
        };
        addFace(top, 'top', null, [[0, 0], [1, 0], [1, 1], [0, 1]]);
        const sideNormals = [[0, -1], [1, 0], [0, 1], [-1, 0]];
        for (let i = 0; i < 4; i++) {
            const j = (i + 1) % 4;
            addFace([top[i], top[j], bot[j], bot[i]], 'side', sideNormals[i],
                [[0, 0], [1, 0], [1, 1], [0, 1]]);
        }
        // 奥の面から描く（凸形状なので重心の奥行き順で足りる）
        faces.sort((a, b) => b.depth - a.depth);
        let uphill = null;
        if (tool === 'slope') {
            const len = Math.hypot(d[0], d[1]);
            const ux = d[0] / len, uz = d[1] / len;
            const centerH = 0.5 - 0.35;
            const from = project(-ux * 0.3, centerH - 0.3 / denom, -uz * 0.3);
            const to = project(ux * 0.3, centerH + 0.3 / denom, uz * 0.3);
            uphill = { from: from, to: to, world: [ux, uz] };
        }
        return { faces: faces, uphill: uphill, fwd: fwd, right: right };
    }
    Creative.slotBlockProjection = slotBlockProjection; // 検証用
    // 面の四隅（uv順）から任意のuv位置の画面座標を求める（模様用）
    function facePointAt(face, px, u, v) {
        const q = face.pts.map(px);
        const topX = q[0][0] + (q[1][0] - q[0][0]) * u;
        const topY = q[0][1] + (q[1][1] - q[0][1]) * u;
        const botX = q[3][0] + (q[2][0] - q[3][0]) * u;
        const botY = q[3][1] + (q[2][1] - q[3][1]) * u;
        return [topX + (botX - topX) * v, topY + (botY - topY) * v];
    }
    function facePath(ctx, face, px) {
        ctx.beginPath();
        face.pts.forEach((p, i) => {
            const [x, y] = px(p);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.closePath();
    }
    // スロット/パネル表示だけのデザイン。上面は地形と同じ緑の市松＋
    // 草の粒、側面は上端の草の縁＋地層の帯と粒。実地形の見た目や
    // ブロックの境目には影響しない（輪郭は模様の後に描き直す）。
    function drawFaceDesign(ctx, face, px, size, tool) {
        ctx.save();
        facePath(ctx, face, px);
        ctx.clip();
        const poly = (uvs, fill) => {
            ctx.beginPath();
            uvs.forEach(([u, v], i) => {
                const [x, y] = facePointAt(face, px, u, v);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            });
            ctx.closePath();
            ctx.fillStyle = fill;
            ctx.fill();
        };
        const dot = (u, v, r, fill) => {
            const [x, y] = facePointAt(face, px, u, v);
            ctx.beginPath();
            ctx.arc(x, y, r, 0, Math.PI * 2);
            ctx.fillStyle = fill;
            ctx.fill();
        };
        if (face.kind === 'top') {
            const n = 4;
            for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
                if ((i + j) % 2 === 0) continue;
                poly([[i / n, j / n], [(i + 1) / n, j / n],
                      [(i + 1) / n, (j + 1) / n], [i / n, (j + 1) / n]],
                     'rgba(255,255,255,0.13)');
            }
            // 草の粒（決定的な配置でちらつかせない）
            for (let i = 0; i < 14; i++) {
                const u = ((i * 37) % 89) / 89 * 0.9 + 0.05;
                const v = ((i * 53) % 83) / 83 * 0.9 + 0.05;
                dot(u, v, size * 0.012,
                    i % 3 ? 'rgba(200,255,180,0.55)' : 'rgba(20,80,25,0.35)');
            }
        } else {
            // 地層の帯
            poly([[0, 0.34], [1, 0.34], [1, 0.52], [0, 0.52]],
                 'rgba(0,0,0,0.10)');
            poly([[0, 0.72], [1, 0.72], [1, 1], [0, 1]],
                 'rgba(0,0,0,0.16)');
            // 上端の草の縁（ギザギザ）
            const teeth = 8;
            const fringe = [[0, 0], [1, 0]];
            for (let i = teeth; i >= 0; i--) {
                fringe.push([i / teeth, i % 2 ? 0.10 : 0.24]);
            }
            poly(fringe, tool === 'slope'
                ? 'rgba(165,214,167,0.85)' : 'rgba(129,199,132,0.9)');
            for (let i = 0; i < 10; i++) {
                const u = ((i * 41) % 79) / 79 * 0.92 + 0.04;
                const v = 0.3 + ((i * 29) % 61) / 61 * 0.62;
                dot(u, v, size * 0.011, 'rgba(0,0,0,0.20)');
            }
        }
        ctx.restore();
    }
    function drawBlockCanvas(canvas, tool, slopeDir) {
        if (!canvas || !canvas.getContext) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const size = canvas.width;
        const proj = slotBlockProjection(
            tool, slopeDir, slotCameraAngle(), slotCameraElev());
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        proj.faces.forEach((face) => face.pts.forEach((p) => {
            minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
            minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        }));
        const scale = (size * 0.86) /
            Math.max(maxX - minX, maxY - minY, 0.001);
        const cx = size / 2 - (minX + maxX) / 2 * scale;
        const cy = size / 2 - (minY + maxY) / 2 * scale;
        const px = (p) => [cx + p.x * scale, cy + p.y * scale];
        ctx.clearRect(0, 0, size, size);
        ctx.lineJoin = 'round';
        proj.faces.forEach((face) => {
            let fill;
            if (face.kind === 'top') {
                fill = tool === 'slope' ? '#81c784' : '#4caf50';
            } else {
                const n = face.normal;
                const lit = (n[0] * proj.right[0] + n[1] * proj.right[1]) * 0.5 -
                    (n[0] * proj.fwd[0] + n[1] * proj.fwd[1]) * 0.5;
                const base = tool === 'slope' ? [104, 159, 56] : [56, 142, 60];
                const k = 0.72 + 0.28 * Math.max(-1, Math.min(1, lit));
                fill = 'rgb(' + base.map((v) => Math.round(v * k)).join(',') + ')';
            }
            facePath(ctx, face, px);
            ctx.fillStyle = fill;
            ctx.fill();
            drawFaceDesign(ctx, face, px, size, tool);
            facePath(ctx, face, px);
            ctx.strokeStyle = 'rgba(27,94,32,0.85)';
            ctx.lineWidth = Math.max(1, size / 56);
            ctx.stroke();
        });
        if (proj.uphill) {
            const [x1, y1] = px(proj.uphill.from);
            const [x2, y2] = px(proj.uphill.to);
            const ang = Math.atan2(y2 - y1, x2 - x1);
            const head = size * 0.09;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.moveTo(x2, y2);
            ctx.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
            ctx.moveTo(x2, y2);
            ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
            ctx.strokeStyle = 'rgba(255,255,255,0.95)';
            ctx.lineWidth = Math.max(1.5, size / 36);
            ctx.lineCap = 'round';
            ctx.stroke();
        }
    }
    function drawSlotBlock(canvas) {
        drawBlockCanvas(canvas, Creative.tool, Creative.slopeDir);
        slotDrawnKey = slotStateKey();
    }
    function drawPanelBlocks() {
        // ダイアログを閉じても中身のcanvasはDOMに残る。閉じている間は
        // 見えない9枚をカメラ回転のたびに描き直さない。
        const overlay = document.getElementById('creative-dialog');
        if (!overlay || overlay.style.display === 'none') return;
        document.querySelectorAll('.creative-tool-canvas').forEach((canvas) => {
            drawBlockCanvas(canvas, canvas.getAttribute('data-tool'),
                canvas.getAttribute('data-dir'));
        });
    }
    function slotStateKey() {
        // 向きは約1度刻みで見る。変わった時だけ描き直す
        return Creative.tool + '|' + Creative.slopeDir + '|' +
            Math.round(slotCameraAngle() * 57.3) + '|' +
            Math.round(slotCameraElev() * 57.3);
    }
    // カメラの向きが変わったらスロットと選択パネルの見え方も追随させる。
    // 80ms間隔で状態キーだけ比べ、変わった時だけ小さなcanvasを描き直す。
    function ensureSlotWatch() {
        if (window.__creativeSlotWatch) return;
        window.__creativeSlotWatch = setInterval(() => {
            if (!isCreative()) return;
            if (slotStateKey() === slotDrawnKey) return;
            const canvas = document.getElementById('creative-slot-canvas');
            if (canvas) drawBlockCanvas(canvas, Creative.tool, Creative.slopeDir);
            else if (Creative.tool === 'full' || Creative.tool === 'slope') {
                refreshSlotUI();
            }
            drawPanelBlocks();
            slotDrawnKey = slotStateKey();
        }, 80);
    }
    function refreshSlotUI() {
        const slot = document.getElementById('item-slot');
        if (!slot) return;
        slot.classList.add('active');
        slot.classList.remove('cooling');
        slot.style.pointerEvents = 'auto';
        const isBlock = Creative.tool === 'full' || Creative.tool === 'slope';
        slot.innerHTML = (isBlock
            ? '<canvas id="creative-slot-canvas" width="112" height="112" ' +
              'style="display:block;margin:0 auto;width:52px;height:52px;pointer-events:none;"></canvas>'
            : '<span style="font-size:28px;">' + toolLabel() + '</span>') +
            '<div style="position:absolute;bottom:-6px;right:-6px;font-size:15px;">' +
            (Creative.fly ? '🪽' : '🚶') + '</div>';
        if (isBlock) {
            drawSlotBlock(document.getElementById('creative-slot-canvas'));
            ensureSlotWatch();
        }
    }
    function setFlyMode(fly) {
        Creative.fly = !!fly;
        window.isSpectatorMode = Creative.fly;
        if (typeof window.toggleSpectatorUI === 'function') {
            window.toggleSpectatorUI(Creative.fly);
        }
        if (!Creative.fly && typeof window.setIsJumping === 'function') {
            window.setIsJumping(true);
            window.setVerticalVelocity(0);
        }
        refreshSlotUI();
        refreshFlyBtn();
    }
    // 右上の歩行/飛行切り替えボタンの表示を現在のモードに合わせる
    function refreshFlyBtn() {
        const btn = document.getElementById('creative-fly-mode-btn');
        if (!btn) return;
        btn.textContent = Creative.fly ? '🪽 飛行モード' : '👣 歩行モード';
        btn.style.borderColor = Creative.fly ? '#4fc3f7' : 'rgba(255,204,0,0.9)';
    }

    function showToolPanel() {
        const blockCanvas = (tool, dir) =>
            '<canvas class="creative-tool-canvas" data-tool="' + tool + '"' +
            (dir ? ' data-dir="' + dir + '"' : '') +
            ' width="112" height="112" ' +
            'style="display:block;margin:0 auto;width:44px;height:44px;pointer-events:none;"></canvas>';
        const slopeButtons = SLOPE_DIRS.map((dir) =>
            '<button class="creative-tool-btn" data-tool="slope" data-dir="' + dir + '">' +
            blockCanvas('slope', dir) +
            '<span style="display:block;font-size:11px;line-height:1.3;">坂道・' + SLOPE_LABELS[dir] + '</span></button>'
        ).join('');
        showCreativeDialog(
            '<div style="font-size:16px;font-weight:bold;margin-bottom:8px;">道具を選ぶ</div>' +
            '<div class="creative-tool-grid">' +
            '<button class="creative-tool-btn" data-tool="empty"><span style="display:block;font-size:30px;line-height:44px;">✋</span><span style="display:block;font-size:11px;line-height:1.3;">空（テストプレイ）</span></button>' +
            '<button class="creative-tool-btn" data-tool="delete"><span style="display:block;font-size:30px;line-height:44px;">🧹</span><span style="display:block;font-size:11px;line-height:1.3;">削除</span></button>' +
            '<button class="creative-tool-btn" data-tool="full">' + blockCanvas('full') +
            '<span style="display:block;font-size:11px;line-height:1.3;">フルブロック</span></button>' +
            slopeButtons +
            '</div>' +
            '<button id="creative-spawn-btn" class="creative-dialog-btn" style="margin-top:10px;">🚩 現在地と向きをスポーンにする</button>' +
            '<button id="creative-dialog-close" class="creative-dialog-btn secondary" style="margin-top:8px;">閉じる</button>');
        drawPanelBlocks();
        ensureSlotWatch();
        document.querySelectorAll('.creative-tool-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                Creative.tool = btn.getAttribute('data-tool');
                const dir = btn.getAttribute('data-dir');
                if (dir) Creative.slopeDir = dir;
                refreshSlotUI();
                closeCreativeDialog();
            });
        });
        const spawnBtn = document.getElementById('creative-spawn-btn');
        if (spawnBtn) spawnBtn.addEventListener('click', () => {
            setSpawnHere();
            closeCreativeDialog();
        });
        bindDialogClose();
    }

    function setSpawnHere() {
        if (typeof player === 'undefined' || !player) return;
        const bs = blockSize();
        const norm = normalizeBlocks(Creative.blocks, Creative.spawn);
        const cellX = Math.floor(player.position.x / bs + norm.size[0] / 2) + norm.origin.x;
        const cellZ = Math.floor(player.position.z / bs + norm.size[2] / 2) + norm.origin.z;
        const yUnits = Math.round(player.position.y / (bs / 2)) + norm.origin.y;
        const angle = window.mainContext ? window.mainContext.currentFacingAngle : 0;
        Creative.spawn = { x: cellX, z: cellZ, y: yUnits, angle: angle };
        updateSpawnMarker();
        scheduleGaugeUpdate();
        scheduleWorkSave();
        sendCreative({ type: 'creative_spawn', spawn: Creative.spawn });
        log('<span style="color:#ffcc00;">🚩 スポーン地点をここに決めました。</span>');
    }

    // 既存マップ（map_list）を編集用に読み込む。スポーンはそのマップの
    // spawnGrid・地表高度・spawnAngleを使う。作者名は現在の作成者のまま
    // （QR保存時は読み込んだ人／共同時はGRAVITY作成者の名前になる）。
    function loadExistingMap(mapData) {
        const apply = () => {
            const data = window['MapData_' + mapData.id];
            if (!data || !data.blocks) {
                alert('マップデータを読み込めませんでした。');
                return;
            }
            const blocks = new Map();
            data.blocks.forEach((b) => {
                blocks.set(cellKey(b[0], b[1], b[2]),
                    b[3] === 'slope' ? { type: 'slope', dir: b[4] } : { type: 'full' });
            });
            let spawn = null;
            if (mapData.spawnGrid) {
                let y = 2;
                if (window.MapGenerator &&
                    typeof window.MapGenerator.getColumnSurfaceUnits === 'function') {
                    const surface = window.MapGenerator.getColumnSurfaceUnits(
                        data, mapData.spawnGrid.row, mapData.spawnGrid.col);
                    if (surface !== null && surface !== undefined) y = surface;
                }
                spawn = {
                    x: mapData.spawnGrid.row,
                    z: mapData.spawnGrid.col,
                    y: y,
                    angle: typeof mapData.spawnAngle === 'number'
                        ? mapData.spawnAngle - Math.PI : 0
                };
            }
            Creative.gotRemoteState = true;
            applyDecodedMap({ blocks: blocks, spawn: spawn, author: Creative.author });
            broadcastCreativeState(true);
            log('<span style="color:#aaffaa;">既存マップ「' + escapeHtml(mapData.title) +
                '」を読み込みました。</span>');
        };
        if (window['MapData_' + mapData.id]) {
            apply();
        } else if (window.loadGameScript) {
            window.loadGameScript(mapData.script, (success) => {
                if (success === false) {
                    alert('マップデータを読み込めませんでした。');
                    return;
                }
                apply();
            });
        } else {
            alert('マップデータを読み込めませんでした。');
        }
    }

    function showLoadDialog() {
        showCreativeDialog(
            '<div style="font-size:16px;font-weight:bold;margin-bottom:10px;">マップ読み込み</div>' +
            '<div style="font-size:13px;margin-bottom:8px;">フラット（平らな地形）を作る</div>' +
            '<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;">' +
            '<label style="font-size:13px;">横 <input id="creative-flat-w" type="number" value="30" min="1" style="width:64px;padding:8px;border-radius:6px;border:1px solid #555;background:#222;color:white;font-size:16px;"></label>' +
            '<label style="font-size:13px;">縦 <input id="creative-flat-d" type="number" value="30" min="1" style="width:64px;padding:8px;border-radius:6px;border:1px solid #555;background:#222;color:white;font-size:16px;"></label>' +
            '<button id="creative-flat-btn" class="creative-dialog-btn" style="flex:1;">フラットを作る</button>' +
            '</div>' +
            '<button id="creative-existing-btn" class="creative-dialog-btn secondary" style="margin:12px 0;">🗺 既存のマップを読み込む</button>' +
            '<button id="creative-load-qr-btn" class="creative-dialog-btn">📷 QR画像から読み込む</button>' +
            '<button id="creative-dialog-close" class="creative-dialog-btn secondary" style="margin-top:8px;">閉じる</button>');
        const flatBtn = document.getElementById('creative-flat-btn');
        if (flatBtn) flatBtn.addEventListener('click', () => {
            const w = parseInt(document.getElementById('creative-flat-w').value, 10);
            const d = parseInt(document.getElementById('creative-flat-d').value, 10);
            closeCreativeDialog();
            createFlat(w, d);
            log('<span style="color:#aaffaa;">フラットを作りました。スロットをタップして道具を選んでください。</span>');
        });
        const existingBtn = document.getElementById('creative-existing-btn');
        if (existingBtn) existingBtn.addEventListener('click', () => {
            // 通常ゲームのマップ選択画面（3Dプレビュー回転）を流用し、
            // 申請・投票なしで「選んで読み込む」だけにする。
            if (!window.MapManager || typeof window.MapManager.openSelector !== 'function' ||
                !window.MapList || window.MapList.length === 0) {
                alert('マップ選択画面を開けませんでした。');
                return;
            }
            if (!document.getElementById('map-window') &&
                typeof window.MapManager.initUI === 'function') {
                window.MapManager.initUI();
            }
            closeCreativeDialog();
            window.MapManager.openSelector({
                title: '既存のマップを読み込む',
                buttonText: 'このマップを読み込む',
                onSelect: (mapData) => loadExistingMap(mapData),
                onCancel: () => showLoadDialog()
            });
        });
        const qrBtn = document.getElementById('creative-load-qr-btn');
        if (qrBtn) qrBtn.addEventListener('click', () => {
            closeCreativeDialog();
            pickQrFile((decoded) => {
                Creative.gotRemoteState = true;
                applyDecodedMap(decoded, '', '');
                broadcastCreativeState(true);
                log('<span style="color:#e1bee7;">' + escapeHtml(decoded.author || 'だれか') +
                    'のオリジナルマップを読み込みました。</span>');
            });
        });
        bindDialogClose();
    }

    // QR保存: 全体プレビューを回転させて角度を選び、合成画像を表示する
    function showSaveDialog() {
        if (Creative.blocks.size === 0) {
            alert('まだブロックがありません。先にフラットを作るかQRを読み込んでください。');
            return;
        }
        if (Creative.compressedSize > QR_LIMIT) {
            alert('容量が' + QR_LIMIT + 'バイトを超えているためQR保存できません。形をシンプルにしてください。');
            return;
        }
        showCreativeDialog(
            '<div style="font-size:16px;font-weight:bold;margin-bottom:8px;">QR保存</div>' +
            '<div style="font-size:13px;margin-bottom:8px;">ドラッグで回転させて、スクリーンショットの角度を選んでください。</div>' +
            '<div id="creative-save-preview" style="width:100%;height:260px;background:#87CEEB;border-radius:8px;overflow:hidden;position:relative;"></div>' +
            '<button id="creative-save-make-btn" class="creative-dialog-btn" style="margin-top:12px;">この角度でQR画像を作る</button>' +
            '<button id="creative-dialog-close" class="creative-dialog-btn secondary" style="margin-top:8px;">閉じる</button>');
        bindDialogClose();

        const container = document.getElementById('creative-save-preview');
        const preview = createMapPreview(container, Creative.blocks);
        Creative._savePreview = preview;
        const makeBtn = document.getElementById('creative-save-make-btn');
        if (makeBtn) makeBtn.addEventListener('click', () => {
            makeQrImage(preview).catch((e) => alert(e.message || 'QR画像を作れませんでした。'));
        });
    }

    function createMapPreview(container, blocks) {
        const norm = normalizeBlocks(blocks, null);
        const sceneP = new THREE.Scene();
        sceneP.background = new THREE.Color(0x87CEEB);
        const cameraP = new THREE.PerspectiveCamera(50, 1, 0.1, 2000);
        const rendererP = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
        rendererP.setPixelRatio(window.devicePixelRatio || 1);
        sceneP.add(new THREE.AmbientLight(0xffffff, 0.7));
        const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
        dirLight.position.set(20, 40, 20);
        sceneP.add(dirLight);
        const backup = window.MapGenerator ? window.MapGenerator.rawMapData : null;
        if (window.MapGenerator) {
            window.MapGenerator.rawMapData = { size: norm.size, blocks: norm.blocks };
            const mesh = window.MapGenerator.createMesh();
            sceneP.add(mesh);
            window.MapGenerator.rawMapData = backup;
        }
        const dom = rendererP.domElement;
        dom.style.width = '100%';
        dom.style.height = '100%';
        container.appendChild(dom);
        const preview = {
            scene: sceneP, camera: cameraP, renderer: rendererP,
            angle: Math.PI / 4, size: norm.size, dragging: false, lastX: 0,
            render: function () {
                const w = container.clientWidth || 320;
                const h = container.clientHeight || 260;
                cameraP.aspect = w / h;
                cameraP.updateProjectionMatrix();
                rendererP.setSize(w, h);
                const bs = blockSize();
                const maxDim = Math.max(norm.size[0], norm.size[2], 1);
                const actual = maxDim * bs;
                const dist = actual * 0.95;
                const height = actual * 0.72;
                cameraP.position.set(
                    Math.sin(preview.angle) * dist, height,
                    Math.cos(preview.angle) * dist);
                cameraP.lookAt(0, norm.size[1] * bs / 4, 0);
                rendererP.render(sceneP, cameraP);
            }
        };
        const onStart = (x) => { preview.dragging = true; preview.lastX = x; };
        const onMove = (x) => {
            if (!preview.dragging) return;
            preview.angle -= (x - preview.lastX) * 0.01;
            preview.lastX = x;
            preview.render();
        };
        const onEnd = () => { preview.dragging = false; };
        dom.addEventListener('mousedown', (e) => { e.stopPropagation(); onStart(e.clientX); });
        dom.addEventListener('touchstart', (e) => {
            e.stopPropagation();
            onStart(e.touches[0].clientX);
        }, { passive: false });
        dom.addEventListener('touchmove', (e) => {
            e.stopPropagation();
            e.preventDefault();
            onMove(e.touches[0].clientX);
        }, { passive: false });
        dom.addEventListener('touchend', onEnd);
        preview.dispose = function () {
            document.removeEventListener('mousemove', preview._onMove);
            document.removeEventListener('mouseup', onEnd);
            if (rendererP.forceContextLoss) rendererP.forceContextLoss();
            rendererP.dispose();
        };
        preview._onMove = (e) => onMove(e.clientX);
        document.addEventListener('mousemove', preview._onMove);
        document.addEventListener('mouseup', onEnd);
        setTimeout(() => preview.render(), 10);
        return preview;
    }

    function makeQrImage(preview) {
        return ensureLibs(['pako', 'QRCode']).then((ok) => {
            if (!ok) throw new Error('QR生成の準備ができていません。通信環境を確認してください。');
            const data = encodeMap(currentMapObject());
            if (data.length > QR_LIMIT) {
                throw new Error('容量が' + QR_LIMIT + 'バイトを超えているためQR保存できません。');
            }
            const qrCanvas = document.createElement('canvas');
            return window.QRCode.toCanvas(qrCanvas,
                [{ data: data, mode: 'byte' }],
                { errorCorrectionLevel: 'L', margin: 4, width: 800 })
                .then(() => composeQrImage(qrCanvas, preview));
        });
    }
    function composeQrImage(qrCanvas, preview) {
        // お絵描きバトルと同じ1560×1020合成: 左QR、右スクリーンショット、上にアイコンと名前
        const canvas = document.createElement('canvas');
        canvas.width = 1560;
        canvas.height = 1020;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        // QR(800px)には文字を重ねない。見出しは上の余白に置く。
        ctx.drawImage(qrCanvas, 40, 180);
        ctx.fillStyle = '#000000';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = 'bold 40px sans-serif';
        ctx.fillText('オリジナルマップ', 440, 90);

        if (preview) {
            preview.render();
            const shot = preview.renderer.domElement;
            // 右枠 880〜1520 × 260〜900 に、縦横比を崩さず中央切り取りで収める
            const side = Math.min(shot.width, shot.height);
            ctx.drawImage(shot,
                (shot.width - side) / 2, (shot.height - side) / 2, side, side,
                880, 260, 640, 640);
            if (typeof preview.dispose === 'function') preview.dispose();
        }

        const author = Creative.author || myName();
        const finish = (iconImg) => {
            ctx.font = 'bold 36px sans-serif';
            const nameWidth = ctx.measureText(author).width;
            let totalWidth = nameWidth + (iconImg ? 64 : 0);
            let startX = 1200 - totalWidth / 2;
            if (iconImg) {
                ctx.save();
                ctx.beginPath();
                ctx.arc(startX + 24, 90, 24, 0, Math.PI * 2);
                ctx.closePath();
                ctx.clip();
                ctx.drawImage(iconImg, startX, 66, 48, 48);
                ctx.restore();
                ctx.textAlign = 'left';
                ctx.fillStyle = '#333333';
                ctx.fillText(author, startX + 64, 90);
            } else if (Creative.authorIcon) {
                ctx.textAlign = 'center';
                ctx.fillStyle = '#333333';
                ctx.fillText(Creative.authorIcon + ' ' + author, 1200, 90);
            } else {
                ctx.textAlign = 'center';
                ctx.fillStyle = '#333333';
                ctx.fillText(author, 1200, 90);
            }
            const url = canvas.toDataURL('image/png');
            showCreativeDialog(
                '<div style="font-size:16px;font-weight:bold;margin-bottom:8px;">QR画像ができました</div>' +
                '<img src="' + url + '" style="width:100%;border-radius:8px;background:white;">' +
                '<div style="font-size:13px;line-height:1.6;margin:10px 0;">' +
                '画像を長押しして「写真に追加」で保存してください。' +
                'この画像を読み込むとマップを復元できます。</div>' +
                '<button id="creative-dialog-close" class="creative-dialog-btn">閉じる</button>');
            bindDialogClose();
        };
        if (Creative.authorPortrait) {
            const img = new Image();
            img.crossOrigin = 'Anonymous';
            img.onload = () => finish(img);
            img.onerror = () => finish(null);
            img.src = Creative.authorPortrait;
        } else {
            finish(null);
        }
    }

    function showCreativeMenu() {
        showCreativeDialog(
            '<div style="font-size:16px;font-weight:bold;margin-bottom:10px;">メニュー</div>' +
            '<button id="creative-load-btn" class="creative-dialog-btn">📂 読み込み</button>' +
            '<button id="creative-save-btn" class="creative-dialog-btn" style="margin-top:8px;">💾 QR保存</button>' +
            '<button id="creative-multi-btn" class="creative-dialog-btn" style="margin-top:8px;">👥 マルチプレイ申請</button>' +
            '<button id="creative-title-btn" class="creative-dialog-btn" style="margin-top:8px;">🏠 タイトルへ</button>' +
            '<button id="creative-dialog-close" class="creative-dialog-btn secondary" style="margin-top:8px;">閉じる</button>');
        document.getElementById('creative-load-btn').addEventListener('click', showLoadDialog);
        document.getElementById('creative-save-btn').addEventListener('click', showSaveDialog);
        document.getElementById('creative-multi-btn').addEventListener('click', () => {
            closeCreativeDialog();
            startMultiCreate();
        });
        document.getElementById('creative-title-btn').addEventListener('click', () => {
            saveWorkToStorage();
            // 全てリフレッシュしてJS読み込み前から始める。
            // 招待URLパラメータ等が残って再入室しないよう除去する。
            // localStorageの作業中データは消さない。
            location.replace(location.pathname);
        });
        bindDialogClose();
    }

    function setupCreativeUI() {
        if (document.getElementById('creative-ui')) return;
        const style = document.createElement('style');
        style.innerHTML =
            '.creative-dialog-btn{width:100%;padding:12px;background:#4CAF50;color:white;' +
            'font-size:15px;font-weight:bold;border:none;border-radius:8px;cursor:pointer;' +
            'box-shadow:0 4px 10px rgba(0,0,0,0.4);}' +
            '.creative-dialog-btn.secondary{background:#444;}' +
            '.creative-dialog-btn:disabled{opacity:0.45;}' +
            '.creative-tool-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}' +
            '.creative-tool-btn{text-align:center;padding:6px 4px;background:#2a2a35;color:white;font-size:24px;' +
            'border:2px solid #555;border-radius:10px;cursor:pointer;}' +
            '.creative-tool-btn:active{background:#4a4020;border-color:#ffcc00;}' +
            'body.creative-mode #minigame-btn,body.creative-mode #map-change-btn,body.creative-mode #how-to-play-btn{display:none !important;}' +
            // 効果音ボタンは通常位置だと左上の容量ゲージ＋メニューに
            // 完全に隠れて押せないため、クリエイティブ中だけその下へ逃がす
            'body.creative-mode #sfx-btn{top:206px !important;}' +
            'body.creative-mode #sfx-panel{top:256px !important;}' +
            '@media (min-height:812px){body.creative-mode #sfx-btn{top:230px !important;}' +
            'body.creative-mode #sfx-panel{top:280px !important;}}';
        document.head.appendChild(style);
        document.body.classList.add('creative-mode');

        const uiLayer = document.getElementById('ui-layer') || document.body;
        const topExclusion = window.innerHeight >= 812 ? 98 : 74;

        const panel = document.createElement('div');
        panel.id = 'creative-ui';
        panel.style.cssText = 'position:absolute;left:10px;top:' + (topExclusion + 15) + 'px;' +
            'z-index:200;pointer-events:auto;font-family:sans-serif;display:flex;' +
            'flex-direction:column;gap:6px;max-width:62vw;';
        panel.innerHTML =
            '<div style="background:rgba(20,20,30,0.85);border:2px solid #ffcc00;border-radius:10px;padding:8px 10px;color:white;">' +
            '<div style="font-weight:bold;font-size:14px;">🛠 クリエイティブ</div>' +
            '<div id="creative-gauge-text" style="font-size:12px;margin-top:4px;">容量 0 / ' + QR_LIMIT + ' バイト</div>' +
            '<div style="height:8px;background:rgba(255,255,255,0.2);border-radius:4px;margin-top:4px;overflow:hidden;">' +
            '<div id="creative-gauge-bar" style="height:100%;width:0%;background:#4CAF50;"></div></div></div>' +
            '<button id="creative-menu-btn" class="creative-menu-btn" style="align-self:flex-start;">☰ メニュー</button>';
        const menuStyle = document.createElement('style');
        menuStyle.innerHTML = '.creative-menu-btn{padding:8px 10px;background:rgba(40,40,60,0.9);' +
            'border:2px solid rgba(255,204,0,0.9);border-radius:8px;color:white;font-weight:bold;' +
            'font-size:13px;cursor:pointer;font-family:sans-serif;}' +
            '.creative-menu-btn:disabled{opacity:0.45;}';
        document.head.appendChild(menuStyle);
        uiLayer.appendChild(panel);
        panel.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });
        panel.addEventListener('mousedown', (e) => e.stopPropagation());

        document.getElementById('creative-menu-btn').addEventListener('click', showCreativeMenu);

        // カメラ/移動モード切替ボタン（右上。ミニゲームボタンが無い分を使う）
        const camPanel = document.createElement('div');
        camPanel.id = 'creative-camera-ui';
        camPanel.style.cssText = 'position:absolute;right:10px;top:' + (topExclusion + 15) + 'px;' +
            'z-index:200;pointer-events:auto;display:flex;flex-direction:column;gap:6px;';
        camPanel.innerHTML =
            '<button id="creative-control-mode-btn" class="creative-menu-btn" ' +
            'style="font-size:14px;padding:10px 14px;"></button>' +
            '<button id="creative-fly-mode-btn" class="creative-menu-btn" ' +
            'style="font-size:14px;padding:10px 14px;"></button>';
        uiLayer.appendChild(camPanel);
        camPanel.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });
        camPanel.addEventListener('mousedown', (e) => e.stopPropagation());
        const modeBtn = document.getElementById('creative-control-mode-btn');
        const refreshModeBtn = () => {
            const cam = Creative.controlMode === 'camera';
            modeBtn.textContent = cam ? '🎥 カメラモード' : '🚶 移動モード';
            modeBtn.style.borderColor = cam ? '#4fc3f7' : 'rgba(255,204,0,0.9)';
        };
        refreshModeBtn();
        refreshFlyBtn();
        document.getElementById('creative-fly-mode-btn').addEventListener('click', () => {
            setFlyMode(!Creative.fly);
            log(Creative.fly
                ? '<span style="color:#aee7ff;">🪽 飛行モード: 上下ボタンで高さを変えられます。</span>'
                : '<span style="color:#ffe9a8;">👣 歩行モード: 地面を歩いて確かめられます。</span>');
        });
        modeBtn.addEventListener('click', () => {
            Creative.controlMode = Creative.controlMode === 'camera' ? 'move' : 'camera';
            refreshModeBtn();
            log(Creative.controlMode === 'camera'
                ? '<span style="color:#aee7ff;">🎥 カメラモード: ドラッグでカメラと向きを変えます。</span>'
                : '<span style="color:#ffe9a8;">🚶 移動モード: ドラッグで移動します。</span>');
        });

        // スロットタップで選択パネル（アイテム使用より先に拾う）
        const slot = document.getElementById('item-slot');
        if (slot && !slot.__creativeBound) {
            slot.__creativeBound = true;
            const openPanel = (e) => {
                if (!isCreative()) return;
                e.preventDefault();
                e.stopPropagation();
                showToolPanel();
            };
            slot.addEventListener('touchstart', openPanel, { capture: true, passive: false });
            slot.addEventListener('mousedown', openPanel, { capture: true });
        }
        refreshSlotUI();
    }

    // カメラ角度: 通常カメラの後に、プレイヤーを中心にカメラを上下へ
    // 回り込ませて見上げ・見下ろしを作る。注視点は常にプレイヤーなので
    // キャラクターは画面中央に収まる。
    // 注意: カメラ位置は次フレームのlerpの起点になるため、前フレームで
    // 足した分を先に差し引いてから通常カメラを回す。差し引かないと
    // 毎フレームの変更が蓄積し、カメラが際限なく離れてしまう。
    const CAM_DIST_MAX = 34; // プレイヤーからのカメラ距離の上限（通常約28）
    function wrapCameraPitch() {
        if (window.__creativeCameraWrapped) return;
        if (typeof window.updateCamera !== 'function') return;
        window.__creativeCameraWrapped = true;
        const original = window.updateCamera;
        let lastDelta = null; // 前フレームで足したカメラ位置のずれ
        window.updateCamera = function (instant, delta, ctx) {
            const context = ctx || window.mainContext;
            if (lastDelta && context && context.camera) {
                context.camera.position.sub(lastDelta);
                lastDelta = null;
            }
            original(instant, delta, ctx);
            if (!isCreative()) return;
            if (!context || !context.camera || !context.player) return;
            if (typeof THREE === 'undefined') return;
            const cam = context.camera;
            const target = context.player.position.clone();
            target.y += 1.0;
            const offset = cam.position.clone().sub(target);
            const dist = offset.length();
            if (!dist) return;
            // 距離上限: 離れすぎたら上限まで引き戻す
            if (dist > CAM_DIST_MAX) offset.multiplyScalar(CAM_DIST_MAX / dist);
            // プレイヤー中心に上下へ回り込む（距離は変えない）
            if (Creative.cameraPitch) {
                const right = new THREE.Vector3(offset.z, 0, -offset.x);
                if (right.lengthSq() > 0.0001) {
                    right.normalize();
                    offset.applyAxisAngle(right, Creative.cameraPitch);
                }
            }
            const newPos = target.clone().add(offset);
            lastDelta = newPos.clone().sub(cam.position);
            cam.position.copy(newPos);
            cam.lookAt(target);
        };
    }

    // カメラモード: ドラッグでカメラ角度（左右・上下）とプレイヤーの向きを制御。
    // 短いタップは面タップ設置/削除に譲り、ドラッグが始まったらジョイスティック側の
    // 移動入力を止める（ドラッグ開始時にmoveVectorを消し、captureで以降のmoveを止める）。
    const CAM_DRAG_SENS_X = 0.005;  // rad/px（横ドラッグ約360pxで約103度）
    const CAM_DRAG_SENS_Y = 0.002;  // rad/px（縦ドラッグ。過敏だったため半分に）
    const CAM_PITCH_MAX = 0.7;      // 見上げ/見下ろしの上限（従来⇧⇩と同じ）
    function setupCameraDrag() {
        if (window.__creativeCameraDragBound) return;
        window.__creativeCameraDragBound = true;
        let drag = null;
        const isUiTarget = (target) => {
            return !!(target && typeof target.closest === 'function' &&
                target.closest('#creative-ui,#creative-camera-ui,#creative-dialog,' +
                    '#item-slot,#jump-btn,#bottomUIContainer,#member-window,#map-window,' +
                    'button,input,textarea,select,a'));
        };
        const active = () => isCreative() && Creative.controlMode === 'camera';
        const onDown = (x, y, target, id) => {
            if (!isCreative() || isUiTarget(target)) return;
            if (drag) { drag.cancelled = true; return; } // 複数指は無効
            drag = { id: id, startX: x, startY: y, lastX: x, lastY: y,
                     dragging: false, cancelled: false,
                     modeAtDown: Creative.controlMode };
        };
        const onMove = (x, y, id, e) => {
            if (!drag || drag.id !== id) return;
            // 指を付けたままモード切替した場合と、カメラドラッグ中に
            // 2本目が触れて無効化された場合は、指を離すまでジョイス
            // ティック入力を止める。止めないと、切替先のモードでも
            // 前のドラッグがカメラ回転／歩行として残ってしまう。
            if (drag.modeAtDown !== Creative.controlMode ||
                (drag.cancelled && drag.modeAtDown === 'camera')) {
                if (window.moveVector) window.moveVector.set(0, 0);
                const jb0 = document.getElementById('joystick-base');
                if (jb0) jb0.style.display = 'none';
                if (e) { e.stopPropagation(); if (e.cancelable) e.preventDefault(); }
                drag.lastX = x; drag.lastY = y;
                return;
            }
            if (drag.cancelled || !active()) return;
            if (!drag.dragging &&
                Math.hypot(x - drag.startX, y - drag.startY) <= TAP_MAX_DIST) {
                // 判定待ちの間も最終位置を更新し、ドラッグ開始時に
                // 溜まった移動量でカメラが跳ねないようにする
                drag.lastX = x; drag.lastY = y;
                return;
            }
            if (!drag.dragging) {
                // 判定待ちの間にジョイスティックへ入った移動入力を消す。
                // 消さないと、captureでtouchmoveを止めた後もその入力が
                // 凍結したまま残り、カメラドラッグ中に歩き続けてしまう
                if (window.moveVector) window.moveVector.set(0, 0);
            }
            drag.dragging = true;
            const jb = document.getElementById('joystick-base');
            if (jb) jb.style.display = 'none';
            // ジョイスティックの移動入力と面タップ誤設置を止める
            if (e) { e.stopPropagation(); if (e.cancelable) e.preventDefault(); }
            const dx = x - drag.lastX, dy = y - drag.lastY;
            drag.lastX = x; drag.lastY = y;
            const ctx = window.mainContext;
            if (!ctx) return;
            // 右ドラッグで右を向く、上ドラッグで上を見る（床下設置用）
            ctx.cameraAngle -= dx * CAM_DRAG_SENS_X;
            Creative.cameraPitch = Math.max(-CAM_PITCH_MAX,
                Math.min(CAM_PITCH_MAX, Creative.cameraPitch - dy * CAM_DRAG_SENS_Y));
            // プレイヤーの向きもカメラの向きに合わせる
            ctx.currentFacingAngle = ctx.cameraAngle + Math.PI;
        };
        const onUp = (id) => { if (drag && drag.id === id) drag = null; };
        document.addEventListener('touchstart', (e) => {
            const t = e.changedTouches[0];
            if (t) onDown(t.clientX, t.clientY, e.target, t.identifier);
        }, { capture: true, passive: true });
        document.addEventListener('touchmove', (e) => {
            for (let i = 0; i < e.changedTouches.length; i++) {
                const t = e.changedTouches[i];
                onMove(t.clientX, t.clientY, t.identifier, e);
            }
        }, { capture: true, passive: false });
        document.addEventListener('touchend', (e) => {
            for (let i = 0; i < e.changedTouches.length; i++) {
                onUp(e.changedTouches[i].identifier);
            }
        }, { capture: true, passive: true });
        document.addEventListener('touchcancel', (e) => {
            for (let i = 0; i < e.changedTouches.length; i++) {
                onUp(e.changedTouches[i].identifier);
            }
        }, { capture: true, passive: true });
        document.addEventListener('mousedown', (e) =>
            onDown(e.clientX, e.clientY, e.target, 'mouse'), { capture: true });
        document.addEventListener('mousemove', (e) =>
            onMove(e.clientX, e.clientY, 'mouse', e), { capture: true });
        document.addEventListener('mouseup', () => onUp('mouse'), { capture: true });
    }

    // 面タップでブロック適用。短いタップで指がほぼ動いていない時だけ実行し、
    // 長押し・ドラッグ・ジョイスティック操作ではキャンセルする。
    const TAP_MAX_MS = 250;    // これより長く押したら長押し扱いで設置/削除しない
    const TAP_MAX_DIST = 10;   // px。これより動いたらドラッグ扱いで設置/削除しない
    function setupFaceTap() {
        if (window.__creativeFaceTapBound) return;
        window.__creativeFaceTapBound = true;
        let startInfo = null;
        // タッチの後にブラウザが合成するmousedown/mouseupを無視する期限。
        // 無視しないと、タッチで置いた直後に合成マウスでもう1個置かれ、
        // 1タップで複数のブロックが積み上がってしまう。ただし無視は
        // 面タップ候補（UI以外から始まったタッチ）の直後だけに絞る。
        // UIのタッチまで含めると、その直後の本物のマウスクリック
        // （マウス併用時）まで800ms殺してしまうため。
        let ignoreMouseUntil = 0;
        const touchCandidateIds = new Set();
        const isUiTarget = (target) => {
            return !!(target && typeof target.closest === 'function' &&
                target.closest('#creative-ui,#creative-camera-ui,#creative-dialog,' +
                    '#item-slot,#jump-btn,#bottomUIContainer,#member-window,#map-window,' +
                    '#member-btn,#sfx-btn,#sfx-panel,button,input,textarea,select,a'));
        };
        const onDown = (x, y, target, id) => {
            if (!isCreative() || Creative.tool === 'empty') return;
            if (isUiTarget(target)) return;
            if (startInfo) { startInfo.cancelled = true; return; } // 複数指はキャンセル
            startInfo = { x: x, y: y, id: id, time: Date.now(), cancelled: false };
        };
        const onMove = (x, y, id) => {
            if (!startInfo || startInfo.id !== id) return;
            if (Math.hypot(x - startInfo.x, y - startInfo.y) > TAP_MAX_DIST) {
                startInfo.cancelled = true; // ジョイスティックを倒した
            }
        };
        const onUp = (x, y, id) => {
            if (!startInfo || startInfo.id !== id) return;
            const info = startInfo;
            startInfo = null;
            if (info.cancelled) return;
            if (Math.hypot(x - info.x, y - info.y) > TAP_MAX_DIST) return;
            if (Date.now() - info.time > TAP_MAX_MS) return; // 長押し
            applyFaceTap(x, y);
        };
        const onCancel = (id) => {
            if (startInfo && startInfo.id === id) startInfo = null;
        };
        const noteTouchEnd = (e) => {
            for (let i = 0; i < e.changedTouches.length; i++) {
                if (touchCandidateIds.delete(e.changedTouches[i].identifier)) {
                    ignoreMouseUntil = Date.now() + 800;
                }
            }
        };
        document.addEventListener('touchstart', (e) => {
            if (isCreative() && Creative.tool !== 'empty' && !isUiTarget(e.target)) {
                for (let i = 0; i < e.changedTouches.length; i++) {
                    touchCandidateIds.add(e.changedTouches[i].identifier);
                }
            }
            const t = e.changedTouches[0];
            if (t) onDown(t.clientX, t.clientY, e.target, t.identifier);
        }, { passive: true });
        document.addEventListener('touchmove', (e) => {
            for (let i = 0; i < e.changedTouches.length; i++) {
                const t = e.changedTouches[i];
                onMove(t.clientX, t.clientY, t.identifier);
            }
        }, { passive: true });
        document.addEventListener('touchend', (e) => {
            noteTouchEnd(e);
            const t = e.changedTouches[0];
            if (t) onUp(t.clientX, t.clientY, t.identifier);
        }, { passive: true });
        document.addEventListener('touchcancel', (e) => {
            noteTouchEnd(e);
            const t = e.changedTouches[0];
            if (t) onCancel(t.identifier);
        }, { passive: true });
        document.addEventListener('mousedown', (e) => {
            if (Date.now() < ignoreMouseUntil) return; // 合成マウス
            onDown(e.clientX, e.clientY, e.target, 'mouse');
        });
        document.addEventListener('mousemove', (e) => onMove(e.clientX, e.clientY, 'mouse'));
        document.addEventListener('mouseup', (e) => {
            if (Date.now() < ignoreMouseUntil) return; // 合成マウス
            onUp(e.clientX, e.clientY, 'mouse');
        });
    }

    function applyFaceTap(clientX, clientY) {
        if (!window.mapMesh || typeof camera === 'undefined' || !camera) return;
        if (typeof THREE === 'undefined') return;
        const ndc = new THREE.Vector2(
            (clientX / window.innerWidth) * 2 - 1,
            -(clientY / window.innerHeight) * 2 + 1);
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(ndc, camera);
        const hits = raycaster.intersectObject(window.mapMesh, false);
        if (!hits.length) return;
        const hit = hits[0];
        if (!hit.face) return;
        const normal = hit.face.normal.clone()
            .applyMatrix3(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld))
            .normalize();
        const bs = blockSize();
        const norm = normalizeBlocks(Creative.blocks, Creative.spawn);
        // ワールド座標 → 絶対セル座標
        const toCell = (point) => ({
            x: Math.floor(point.x / bs + norm.size[0] / 2) + norm.origin.x,
            z: Math.floor(point.z / bs + norm.size[2] / 2) + norm.origin.z,
            y: Math.floor(point.y / (bs / 2)) + norm.origin.y
        });
        if (Creative.tool === 'delete') {
            const inside = hit.point.clone().addScaledVector(normal, -0.05);
            const cell = toCell(inside);
            setCell(cell.x, cell.y, cell.z, null, null, true);
            return;
        }
        if (Creative.tool === 'full' || Creative.tool === 'slope') {
            const outside = hit.point.clone().addScaledVector(normal, 0.05);
            const cell = toCell(outside);
            // 坂道は高さ2単位。上面に置く時は底面がそのまま接続する。
            setCell(cell.x, cell.y, cell.z, Creative.tool,
                Creative.tool === 'slope' ? Creative.slopeDir : null, true);
        }
    }

    function askContinueWork(saved) {
        showCreativeDialog(
            '<div style="font-size:16px;font-weight:bold;margin-bottom:10px;">クリエイティブモード</div>' +
            '<div style="font-size:14px;line-height:1.6;margin-bottom:12px;">' +
            '前回の作業データが残っています。続きから作りますか？</div>' +
            '<button id="creative-continue-btn" class="creative-dialog-btn">前回の続きから作る</button>' +
            '<button id="creative-new-btn" class="creative-dialog-btn secondary" style="margin-top:8px;">新しく作る</button>');
        document.getElementById('creative-continue-btn').addEventListener('click', () => {
            closeCreativeDialog();
            ensureLibs(['pako']).then((ok) => {
                if (!ok) {
                    alert('データの読み込み準備ができていません。');
                    return;
                }
                try {
                    const decoded = decodeMap(base64ToBytes(saved.data));
                    applyDecodedMap(decoded, saved.authorPortrait, saved.authorIcon);
                    log('<span style="color:#aaffaa;">前回の続きから再開しました。</span>');
                } catch (e) {
                    alert('前回のデータを読み込めませんでした。');
                }
            });
        });
        document.getElementById('creative-new-btn').addEventListener('click', () => {
            clearWorkStorage();
            closeCreativeDialog();
            showLoadDialog();
        });
    }

    window.initCreativeMode = function () {
        setupCustomMapProposal();
        wrapCustomSyncSend();
        const entry = creativeEntry();
        if (!entry) return;
        if (Creative.active) return;
        Creative.active = true;

        const info = myInfo();
        if (entry.mode === 'guest') {
            // 招待された側。作成者情報は状態同期で受け取る。
            Creative.author = '';
            Creative.isGravityAuthor = false;
        } else {
            Creative.author = myName();
            Creative.authorPortrait = info.portrait || '';
            Creative.authorIcon = info.icon || '';
            Creative.isGravityAuthor = !!entry.isGravityUser;
        }

        // ミニゲーム・アイテムはクリエイティブでは使わない
        if (window.ItemSystem) {
            window.ItemSystem.enabled = false;
            if (typeof window.ItemSystem.clearAllItems === 'function') {
                window.ItemSystem.clearAllItems();
            }
        }
        if (window.MapManager) {
            window.MapManager.currentMapId = 'custom';
        }

        setupCreativeUI();
        wrapCreativeRespawn();
        wrapCameraPitch();
        setupFaceTap();
        setupCameraDrag();
        wrapCreativeSend();
        setFlyMode(true);
        ensureLibs(['pako']).then(() => updateGauge());

        // 最初は何もブロックがなく何も置けない状態から始める
        Creative.blocks = new Map();
        Creative.spawn = null;
        rebuildCreativeMesh();
        movePlayerToSpawn();
        updateGauge();

        if (entry.mode === 'guest' && entry.roomId) {
            connectCreativeRoom(entry.roomId, false);
            log('<span style="color:#e1bee7;">共同クリエイトの部屋に入りました。マップを受け取っています…</span>');
        } else {
            const saved = loadWorkFromStorage();
            if (saved) {
                askContinueWork(saved);
            } else {
                showLoadDialog();
            }
            log('<span style="color:#ffcc00;">🛠 クリエイティブモードです。読み込みからフラットかQRを選んでください。</span>');
        }
    };
})();
