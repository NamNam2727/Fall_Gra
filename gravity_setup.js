// =========================================
// gravity_setup.js
// マッチングUI、Gravity SDKの初期化とエラー処理
// =========================================

// ====== アプリを閉じた時の自動退室処理 ======

// 退室処理を行う関数
let autoExitDone = false;
function autoExitRoom() {
    // beforeunload と pagehide が両方発火しても exit は1回だけ送る
    if (autoExitDone) return;
    // もし SDK が読み込まれていて、退室メソッドが存在すれば実行する
    if (window.AgentSDK && window.AgentSDK.room && typeof window.AgentSDK.room.exit === 'function') {
        autoExitDone = true;
        // ※ここでは await は使えません（ページが閉じる寸前で非同期処理を待てないため）
        // APIを呼び出して、結果を待たずに通信だけ投げます
        try {
            const exitResult = window.AgentSDK.room.exit();
            if (exitResult && typeof exitResult.catch === 'function') exitResult.catch(() => {});
        } catch (e) { /* 閉じる寸前のため握り潰す */ }
        
        // 念のため、同期的な通信（Beacon）をサポートしている環境向けに
        // GRAVITYのサーバーに「離脱した」という信号を別途送るような設計もありますが、
        // 現状のSDKでは exit() を呼び出すのが最善です。
    }
}

// パターン1: 一般的なブラウザ（PCやAndroidなど）が閉じる寸前のイベント
window.addEventListener('beforeunload', function (e) {
    autoExitRoom();
});

// パターン2: iOS(iPhone)のSafariやWebViewなど、beforeunloadが効きにくい環境用のイベント
// 画面が非表示（バックグラウンドに回った時など）になった瞬間に発火します
window.addEventListener('pagehide', function (e) {
    autoExitRoom();
});



// =========================================
// 入室コード(数字ルームIDの短縮表現)
// GRAVITYのルームIDは数字だけなので、32進数に変換して短くする。
// 変換・展開はゲーム側だけで完結し、Cloudflareが動かなくても使える。
// 形式: 先頭1文字 = 元の桁数(A=1桁, B=2桁, ...)、残り = 32進数表現。
// 先頭が必ず英字になるので、数字だけのルームID直接入力と区別でき、
// 先頭ゼロのあるIDも桁数から復元できる。
// 文字種は紛らわしい 0/O, 1/I を除いた32文字。大文字小文字は区別しない。
// =========================================
window.RoomCode = (function () {
    const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32文字
    const BASE = 32n;
    function encode(roomId) {
        const id = String(roomId == null ? '' : roomId).trim();
        if (!/^[0-9]+$/.test(id) || id.length > 26) return null;
        let value = BigInt(id);
        let body = '';
        if (value === 0n) body = ALPHABET[0];
        while (value > 0n) {
            body = ALPHABET[Number(value % BASE)] + body;
            value = value / BASE;
        }
        return String.fromCharCode(64 + id.length) + body;
    }
    function decode(code) {
        const text = String(code == null ? '' : code).trim().toUpperCase();
        if (!/^[A-Z][2-9A-HJ-NP-Z]+$/.test(text)) return null;
        const digits = text.charCodeAt(0) - 64;
        if (digits < 1 || digits > 26) return null;
        let value = 0n;
        for (const ch of text.slice(1)) {
            const idx = ALPHABET.indexOf(ch);
            if (idx < 0) return null;
            value = value * BASE + BigInt(idx);
        }
        const id = value.toString().padStart(digits, '0');
        if (id.length !== digits) return null; // 桁数が合わないコードは無効
        // 再変換して一致するか確認(余分な先頭文字などの不正コードを弾く)
        if (encode(id) !== text) return null;
        return id;
    }
    return { encode, decode };
})();

// =========================================
// Cloudflare無料枠超過の検知
// 枠を超えると外部参加用Worker(fall-gras-link)が朝9時(日本時間、
// UTC 0時のリセット)まで応答しなくなる。WebSocketのハンドシェイク
// 失敗ではHTTPステータスも本文も読めないため、失敗時に軽い確認を
// 行って「枠超え」と「通常の接続不良」を切り分ける。
//  - /health が読めて429+1027相当の本文 -> Workersリクエスト枠超え
//  - /health は正常だが部屋(Durable Object)確認が quota_exceeded
//    -> Durable Objects枠超え(Worker側が例外を捕まえてJSONで返す)
//  - /health がCORSで読めないのにno-corsでは届き、無関係な
//    CORS対応サイト(api.github.com)には読める形で届く
//    -> Cloudflare生成のエラーページ(1027等、Worker未実行)と判断。
//       自分の通信不良なら対照サイトにも届かないので誤検知しない。
// 確認は失敗時にだけ行い、結果は60秒キャッシュする。
// =========================================
window.LinkQuota = (function () {
    const MESSAGE = "サーバーの通信上限を使い切っちゃったため、本日の外部参加はできません。朝9時まで、GRAVITY外からの参加はできません。ごめんね。GRAVITY内同士のマルチプレイは今まで通り遊べます。";
    let cached = null; // {at, quota}
    let inflight = null;
    function base() {
        return window.__fallGraLinkBase || 'https://fall-gras-link.namnam2727.workers.dev';
    }
    function timedFetch(url, options) {
        const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
        const opts = Object.assign({ cache: 'no-store' }, options || {});
        if (controller) opts.signal = controller.signal;
        return fetch(url, opts).finally(() => { if (timer) clearTimeout(timer); });
    }
    function looksLikeQuotaPage(status, text) {
        return status === 429 && /1027|rate limited|plan limits/i.test(text || '');
    }
    async function probe() {
        let healthRes = null;
        let healthText = '';
        try {
            healthRes = await timedFetch(base() + '/health');
            healthText = await healthRes.text().catch(() => '');
        } catch (e) { /* CORS不可・通信不良のどちらか。下で切り分ける */ }
        if (healthRes) {
            if (looksLikeQuotaPage(healthRes.status, healthText)) return true;
            if (!healthRes.ok) return false;
            // Worker自体は生きている。部屋(Durable Object)側の枠だけ
            // 超えている場合があるので、部屋確認も見る。
            try {
                const res = await timedFetch(base() + '/room/check?room=__quota_probe__');
                const data = await res.json().catch(() => null);
                return !!(data && data.error === 'quota_exceeded');
            } catch (e) {
                return false;
            }
        }
        // /health が読めない場合: サーバーへ届いているか(no-cors)と、
        // 自分の通信が生きているか(対照サイト)で切り分ける。
        const reachable = await timedFetch(base() + '/health', { mode: 'no-cors' })
            .then(() => true).catch(() => false);
        if (!reachable) return false;
        const controlOk = await timedFetch('https://api.github.com/zen')
            .then((res) => res.ok).catch(() => false);
        return controlOk;
    }
    function check() {
        const now = Date.now();
        if (cached && now - cached.at < 60000) return Promise.resolve(cached.quota);
        if (!inflight) {
            inflight = probe().catch(() => false).then((quota) => {
                cached = { at: Date.now(), quota: !!quota };
                inflight = null;
                return cached.quota;
            });
        }
        return inflight;
    }
    return { MESSAGE, check, looksLikeQuotaPage };
})();

// =========================================
// 4桁入室コードの照会(Cloudflareの台帳が「4桁 -> ルームID」を覚えている)
// コード発行はGRAVITY内で部屋に入った時にだけ行われ、ブラウザ側は照会のみ。
// Cloudflareが落ちている時は4桁だけ引けなくなり、英字コード・ルームID
// 直接入力・公開ルーム一覧はそのまま使える。
// =========================================
window.resolveShortCode = async function (code) {
    const base = window.__fallGraLinkBase || 'https://fall-gras-link.namnam2727.workers.dev';
    const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
    try {
        const res = await fetch(base + '/code/resolve?code=' + encodeURIComponent(code),
            controller ? { signal: controller.signal } : undefined);
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = JSON.parse(text); } catch (e) { /* JSONでない応答 */ }
        if (res.ok && data && data.ok && data.roomId) return { roomId: String(data.roomId) };
        if (data && data.error === 'quota_exceeded') return { error: 'quota' };
        if (window.LinkQuota.looksLikeQuotaPage(res.status, text)) return { error: 'quota' };
        if (res.status === 429) return { error: 'too_many' };
        if (res.status === 404) return { error: 'not_found' };
        if (await window.LinkQuota.check()) return { error: 'quota' };
        return { error: 'unavailable' };
    } catch (e) {
        if (await window.LinkQuota.check()) return { error: 'quota' };
        return { error: 'unavailable' };
    } finally {
        if (timer) clearTimeout(timer);
    }
};
// 外部参加先の部屋にGRAVITY側プレイヤーがいるか確認する。
// 招待アドレスが古い場合などに、ゲーム画面へ進む前に知らせるため。
window.checkExternalRoom = async function (roomId) {
    const base = window.__fallGraLinkBase || 'https://fall-gras-link.namnam2727.workers.dev';
    const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
    try {
        const res = await fetch(base + '/room/check?room=' + encodeURIComponent(roomId),
            controller ? { signal: controller.signal } : undefined);
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = JSON.parse(text); } catch (e) { /* JSONでない応答 */ }
        if (res.ok && data && data.ok) {
            return data.gravityCount > 0 ? { ok: true } : { ok: false, error: 'room_closed' };
        }
        if ((data && data.error === 'quota_exceeded') ||
            window.LinkQuota.looksLikeQuotaPage(res.status, text)) {
            return { ok: false, error: 'quota' };
        }
        if (await window.LinkQuota.check()) return { ok: false, error: 'quota' };
        return { ok: false, error: 'unavailable' };
    } catch (e) {
        if (await window.LinkQuota.check()) return { ok: false, error: 'quota' };
        return { ok: false, error: 'unavailable' };
    } finally {
        if (timer) clearTimeout(timer);
    }
};
window.shortCodeErrorMessage = function (error) {
    if (error === 'quota') return window.LinkQuota.MESSAGE;
    if (error === 'too_many') return "コード照会が多すぎます。少し待ってから試してください。";
    if (error === 'not_found') return "その4桁コードの部屋が見つかりません。コードを確認してください。";
    return "4桁コードを照会できませんでした。英字コードやルームIDを直接入力するか、公開ルーム一覧から参加してください。";
};

// =========================================
// GRAVITY外起動時の名前+アイコン
// ブラウザで直接開いた時だけ、起動時に名前入力とアイコン選択(4種)を要求する。
// GRAVITY内ではSDKのユーザー情報を使うのでこの画面は出さない。
// 選んだアイコンは外部参加の接続時にCloudflare経由で全員へ同期され、
// メンバーリストと頭上の名前表示に出る(GRAVITYユーザーのportrait表示は従来通り)。
// =========================================
window.ExternalProfile = (function () {
    const ICONS = ['🐸', '🐱', '🐶', '🐰'];
    const MAX_NAME_LENGTH = 12;
    // 空白だけの名前は不可。12文字までに切り詰める。
    function normalizeName(name) {
        return String(name == null ? '' : name).trim().slice(0, MAX_NAME_LENGTH);
    }
    function normalizeIcon(icon) {
        return ICONS.includes(icon) ? icon : ICONS[0];
    }
    function loadSaved() {
        try {
            return {
                name: normalizeName(localStorage.getItem('fallGraProfileName') || ''),
                icon: normalizeIcon(localStorage.getItem('fallGraProfileIcon') || '')
            };
        } catch (e) {
            return { name: '', icon: ICONS[0] };
        }
    }
    function save(profile) {
        try {
            localStorage.setItem('fallGraProfileName', profile.name);
            localStorage.setItem('fallGraProfileIcon', profile.icon);
        } catch (e) { /* 保存できなくても次回入力すればよい */ }
    }
    return { ICONS, MAX_NAME_LENGTH, normalizeName, normalizeIcon, loadSaved, save };
})();

// =========================================
// 招待アドレス(末尾にルームID)
// 開くと名前+アイコン入力のあと、その部屋へ自動で接続する。
// 例: https://namnam2727.github.io/Fall_Gra/?room=98021031110597284
// アドレスの土台は、GitHub Pages上で開いている時は今のアドレスから、
// GRAVITY内WebViewなどアドレスが当てにならない時は読み込んだ
// gravity_setup.js / loader.js のアドレス(github.io)から組み立てる。
// 本番反映でスクリプトのアドレスが本番リポジトリに変われば自動で合う。
// =========================================
window.buildInviteUrl = function (roomId) {
    const id = String(roomId == null ? '' : roomId).trim();
    if (!id) return null;
    let base = null;
    try {
        const loc = window.location;
        if (loc && /^https?:$/.test(loc.protocol) && /\.github\.io$/.test(loc.hostname)) {
            base = loc.origin + loc.pathname.replace(/[^/]*$/, '');
        }
    } catch (e) { /* 下のフォールバックへ */ }
    if (!base) {
        try {
            const scripts = document.getElementsByTagName('script');
            for (let i = 0; i < scripts.length; i++) {
                const m = String(scripts[i].src || '').match(/^(https:\/\/[^/]+\.github\.io\/[^/]+\/)/);
                if (m) { base = m[1]; break; }
            }
        } catch (e) { /* 下のフォールバックへ */ }
    }
    if (!base) base = 'https://namnam2727.github.io/Fall_Gra/';
    return base + '?room=' + encodeURIComponent(id);
};

// =========================================
// 起動UIの自動生成
// index.htmlは最軽量版(SDKとこのファイルの読み込みだけ)で、
// 起動UI(CSS+DOM)はここで生成する。今後index.htmlの載せ替えは不要。
// 古いindex.html(DOMあり)で開かれた場合も、必要な要素が揃っていれば
// そのまま使い、不足があれば中身を生成し直す(二重生成しない)。
// =========================================
function ensureStartupUI() {
    if (!document.getElementById('startup-ui-style')) {
        const st = document.createElement('style');
        st.id = 'startup-ui-style';
        st.textContent = `
        body, html { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background-color: #87CEEB; touch-action: none; user-select: none; -webkit-user-select: none; }
        canvas { display: block; width: 100%; height: 100%; }
        #startup-ui {
            position: absolute; top: 0; left: 0; width: 100%; height: 100%;
            background: url('https://namnam2727.github.io/Fall_Gra/title.PNG') center/cover no-repeat;
            z-index: 10000;
            display: flex; flex-direction: column; align-items: center; justify-content: center;
            color: white; font-family: sans-serif;
        }
        .screen { display: none; flex-direction: column; align-items: center; justify-content: center; width: 100%; height: 100%; }
        .screen.active { display: flex; }
        .loading-panel {
            background: rgba(0, 0, 0, 0.7); border: 1px solid #555; border-radius: 12px;
            padding: 30px 40px; display: flex; flex-direction: column; align-items: center;
            box-shadow: 0 4px 15px rgba(0,0,0,0.5);
        }
        .title-logo { font-size: 36px; font-weight: bold; margin-bottom: 10px; text-shadow: 0 4px 10px rgba(0,255,255,0.5); color: #fff; text-align: center; }
        .sys-msg { margin-top: 10px; font-size: 14px; color: #ffaa00; height: 20px; text-align: center; }
        .room-panel { background: rgba(0,0,0,0.85); border: 1px solid #555; border-radius: 10px; padding: 20px; width: 90%; max-width: 400px; max-height: 90%; display: flex; flex-direction: column; position: relative; pointer-events: auto; overflow-y: auto; -webkit-overflow-scrolling: touch; box-sizing: border-box; }
        .room-header { font-size: 20px; font-weight: bold; margin-bottom: 15px; text-align: center; border-bottom: 1px solid #444; padding-bottom: 10px;}
        .join-id-group { margin-bottom: 15px; display: flex; gap: 8px; }
        .join-id-group input { flex: 1; min-width: 0; padding: 10px; border-radius: 6px; border: 1px solid #555; background: #222; color: white; font-size: 14px; outline: none; }
        .join-id-group button { background: #4CAF50; color: white; border: none; padding: 10px 15px; border-radius: 6px; font-weight: bold; cursor: pointer; transition: 0.2s; white-space: nowrap; }
        .join-id-group button:active { transform: scale(0.95); }
        .create-btn-container { display: flex; justify-content: space-between; gap: 10px; margin-bottom: 20px; width: 100%; }
        .btn-create { background-color: #e94560; color: white; border: none; border-radius: 8px; padding: 10px 0; font-size: 14px; font-weight: bold; cursor: pointer; flex: 1; transition: background-color 0.2s; }
        .btn-create:active { background-color: #c8304a; transform: scale(0.95); }
        .btn-create.private { background-color: #0f3460; border: 1px solid #00ffff; }
        .room-list-container { flex: 1; overflow-y: auto; background: rgba(0,0,0,0.5); border-radius: 6px; padding: 10px; min-height: 80px; margin-bottom: 15px; }
        .room-item { background: #2a2a35; border: 1px solid #444; border-radius: 6px; padding: 10px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; }
        .room-info { display: flex; flex-direction: column; gap: 4px; }
        .room-id { font-weight: bold; font-size: 14px; }
        .room-players { font-size: 12px; color: #aaa; }
        .btn-join { background: #4CAF50; color: white; border: none; padding: 8px 15px; border-radius: 4px; font-weight: bold; cursor: pointer; }
        .btn-join:active { background: #388E3C; transform: scale(0.95); }
        .empty-text { text-align: center; color: #777; font-size: 14px; padding: 20px 0; }
        .btn-secondary { background: transparent; color: #aaa; border: 1px solid #555; padding: 10px 20px; border-radius: 20px; cursor: pointer; align-self: center; font-size: 14px; transition: 0.2s; width: 100%; font-weight: bold; flex-shrink: 0; }
        .btn-secondary:hover { background: rgba(255,255,255,0.1); color: white; }
        .profile-panel { background: rgba(0,0,0,0.85); border: 1px solid #555; border-radius: 10px; padding: 20px; width: 90%; max-width: 400px; display: flex; flex-direction: column; position: relative; pointer-events: auto; box-sizing: border-box; }
        .profile-label { font-size: 14px; color: #aaa; margin-bottom: 6px; }
        #input-profile-name { padding: 12px; border-radius: 6px; border: 1px solid #555; background: #222; color: white; font-size: 16px; outline: none; margin-bottom: 16px; }
        .profile-icons { display: flex; gap: 10px; justify-content: space-between; margin-bottom: 16px; }
        .profile-icon-btn { flex: 1; background: #2a2a35; border: 2px solid #555; border-radius: 10px; padding: 10px 0 6px; cursor: pointer; color: #ccc; font-size: 12px; }
        .profile-icon-btn .profile-icon-emoji { display: block; font-size: 34px; line-height: 1.2; }
        .profile-icon-btn.selected { border-color: #ffcc00; background: #4a4020; color: white; }
        #btn-profile-start { background: #4CAF50; color: white; border: none; padding: 14px; border-radius: 8px; font-size: 16px; font-weight: bold; cursor: pointer; }
        #btn-profile-start:active { transform: scale(0.97); }
        #profile-msg { margin-top: 10px; font-size: 13px; color: #ffaa00; min-height: 18px; text-align: center; }
`;
        (document.head || document.documentElement).appendChild(st);
    }
    const requiredIds = [
        'screen-loading', 'loading-msg', 'screen-profile', 'input-profile-name',
        'profile-icons', 'btn-profile-start', 'profile-msg', 'screen-room',
        'gravity-join-group', 'input-room-id', 'btn-join-by-id',
        'external-join-label', 'input-external-name', 'input-join-code',
        'btn-join-external', 'create-btn-container', 'btn-create-public',
        'btn-create-private', 'room-list-header', 'btn-refresh', 'room-list',
        'btn-local-play', 'btn-creative-mode'
    ];
    let startupUI = document.getElementById('startup-ui');
    const complete = startupUI && requiredIds.every(id => document.getElementById(id));
    if (complete) return;
    if (!startupUI) {
        startupUI = document.createElement('div');
        startupUI.id = 'startup-ui';
        document.body.appendChild(startupUI);
    }
    startupUI.innerHTML = `
    <div id="screen-loading" class="screen active">
        <div class="loading-panel">
            <div class="title-logo">Loading...</div>
            <div class="sys-msg" id="loading-msg">通信環境を確認しています...</div>
        </div>
    </div>
    <div id="screen-profile" class="screen">
        <div class="profile-panel">
            <div class="room-header">名前とアイコンを決めよう</div>
            <div class="profile-label">ユーザー名（12文字まで）</div>
            <input type="text" id="input-profile-name" placeholder="名前を入力" maxlength="12" autocomplete="off">
            <div class="profile-label">アイコン</div>
            <div class="profile-icons" id="profile-icons">
                <button type="button" class="profile-icon-btn" data-icon="🐸"><span class="profile-icon-emoji">🐸</span>かえる</button>
                <button type="button" class="profile-icon-btn" data-icon="🐱"><span class="profile-icon-emoji">🐱</span>ねこ</button>
                <button type="button" class="profile-icon-btn" data-icon="🐶"><span class="profile-icon-emoji">🐶</span>いぬ</button>
                <button type="button" class="profile-icon-btn" data-icon="🐰"><span class="profile-icon-emoji">🐰</span>うさぎ</button>
            </div>
            <button id="btn-profile-start">はじめる</button>
            <div id="profile-msg"></div>
        </div>
    </div>
    <div id="screen-room" class="screen">
        <div class="room-panel">
            <div class="room-header">マルチプレイ ロビー</div>
            <div class="join-id-group" id="gravity-join-group">
                <input type="text" id="input-room-id" placeholder="4桁コードを入力">
                <button id="btn-join-by-id">コードで入室</button>
            </div>
            <div id="external-join-label" style="font-size:14px; margin-bottom:5px; color:#aaa; display:none;">入室コードで参加（アプリ外の人向け）</div>
            <div class="join-id-group" id="external-join-group" style="display:none;">
                <input type="text" id="input-external-name" placeholder="名前" maxlength="12" style="flex:0.8;">
                <input type="text" id="input-join-code" placeholder="4桁コード" maxlength="20" style="text-transform:uppercase;">
                <button id="btn-join-external">参加</button>
            </div>
            <div class="create-btn-container" id="create-btn-container">
                <button id="btn-create-public" class="btn-create">公開<br>ルーム作成</button>
                <button id="btn-create-private" class="btn-create private">非公開<br>ルーム作成</button>
            </div>
            <div id="room-list-header" style="font-size:14px; margin-bottom:5px; color:#aaa; display:flex; justify-content:space-between; align-items:center;">
                公開ルーム一覧
                <button id="btn-refresh" style="background:none; border:1px solid #555; color:#ccc; border-radius:4px; padding:2px 8px; cursor:pointer; font-size:12px;">更新</button>
            </div>
            <div class="room-list-container" id="room-list">
                <div class="empty-text">公開されている部屋がありません。</div>
            </div>
            <button id="btn-local-play" class="btn-secondary">ローカルでプレイ (1人用)</button>
            <button id="btn-creative-mode" class="btn-secondary" style="margin-top:10px; border-color:#ffcc00; color:#ffcc00;">🛠 クリエイティブモード（マップメイク）</button>
        </div>
    </div>
`;
}

async function initGravitySetup() {
    ensureStartupUI();

    // ★変更: isHost（ルーム作成者かどうか）のフラグを追加
    const State = { isLocalMode: false, userInfo: null, currentRoomId: null, roomUsers: [], isHost: false, isExternal: false, joinCode: null, profile: null, isOutside: false, isCreative: false };
    window.GameState = State;

    const screens = {
        loading: document.getElementById('screen-loading'),
        profile: document.getElementById('screen-profile'),
        room: document.getElementById('screen-room')
    };
    const roomListContainer = document.getElementById('room-list');
    const msgElement = document.getElementById('loading-msg');

    // SDK呼び出しが返ってこない場合に画面が止まらないようタイムアウトを付ける (A14)
    // ※タイムアウトしてもSDK側の処理自体はキャンセルできない点に注意
    function withTimeout(promise, ms, label) {
        return Promise.race([
            Promise.resolve(promise),
            new Promise((_, reject) => setTimeout(() => reject(new Error('SDK timeout: ' + label)), ms))
        ]);
    }

    let roomOperationInProgress = false; // 作成/入室の二重実行防止
    let gameRunPrepared = false;         // prepareGameRun の二重実行防止 (A6)
    let externalJoinInProgress = false;  // URL自動入室の照会中はSDK初期化と競合させない
    let sdkInitStarted = false;          // SDK初期化の二重実行防止
    let fallbackDone = false;
    let roomListGeneration = 0;          // ルーム一覧の古い応答で上書きしない
    let pendingInviteCode = null;        // 招待アドレス(?room=)/コード(?code=)の自動入室先
    let pendingAfterProfile = null;      // 名前+アイコン確定後にやること(招待入室/ローカル等)

    function showScreen(screenName) {
        Object.values(screens).forEach(s => { if(s) s.classList.remove('active'); });
        if(screens[screenName]) screens[screenName].classList.add('active');
    }

    // アプリ外の人向け入室コード入力(名前+4桁コード+参加)はGRAVITY外でだけ出す。
    // 旧index内蔵DOMにはexternal-join-groupが無いので、入力欄の親要素で代用する。
    // 初期状態は非表示にしておき、GRAVITY外と確定した時(showOutsideLobby)だけ表示する。
    function setExternalJoinVisible(visible) {
        const label = document.getElementById('external-join-label');
        if (label) label.style.display = visible ? '' : 'none';
        const codeInput = document.getElementById('input-join-code');
        const group = document.getElementById('external-join-group') || (codeInput && codeInput.parentElement);
        if (group) group.style.display = visible ? '' : 'none';
    }
    setExternalJoinVisible(false);

    // =========================================
    // GRAVITY外起動時の名前+アイコン画面
    // 前回入力はプリフィルするが、画面自体は毎回出し、空欄では進めない。
    // =========================================
    let selectedProfileIcon = window.ExternalProfile.ICONS[0];
    function refreshProfileIconSelection() {
        document.querySelectorAll('.profile-icon-btn').forEach(btn => {
            btn.classList.toggle('selected', btn.getAttribute('data-icon') === selectedProfileIcon);
        });
    }
    function showProfileScreen(message, prefillName) {
        State.isOutside = true;
        const saved = window.ExternalProfile.loadSaved();
        selectedProfileIcon = saved.icon;
        const nameInput = document.getElementById('input-profile-name');
        if (nameInput) {
            nameInput.value = window.ExternalProfile.normalizeName(prefillName) || saved.name;
        }
        refreshProfileIconSelection();
        const msg = document.getElementById('profile-msg');
        if (msg) msg.innerText = message || '';
        showScreen('profile');
    }
    document.querySelectorAll('.profile-icon-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            selectedProfileIcon = window.ExternalProfile.normalizeIcon(btn.getAttribute('data-icon'));
            refreshProfileIconSelection();
        });
    });
    const btnProfileStart = document.getElementById('btn-profile-start');
    if (btnProfileStart) btnProfileStart.addEventListener('click', () => {
        const nameInput = document.getElementById('input-profile-name');
        const name = window.ExternalProfile.normalizeName(nameInput ? nameInput.value : '');
        if (!name) {
            const msg = document.getElementById('profile-msg');
            if (msg) msg.innerText = 'ユーザー名を入力してください。';
            if (nameInput) nameInput.focus();
            return; // 空欄(空白のみ含む)では進めない
        }
        const profile = { name: name, icon: selectedProfileIcon };
        State.profile = profile;
        window.ExternalProfile.save(profile);
        // ローカルプレイやロビー表示で使う自分の情報にも反映する
        if (!State.userInfo) State.userInfo = { user_id: 'local_' + Math.random().toString(36).slice(2, 10), portrait: '' };
        State.userInfo.name = profile.name;
        State.userInfo.icon = profile.icon;
        const externalNameInput = document.getElementById('input-external-name');
        if (externalNameInput) externalNameInput.value = profile.name;
        const next = pendingAfterProfile;
        pendingAfterProfile = null;
        if (next) {
            next(profile);
        } else {
            showOutsideLobby();
        }
    });

    // GRAVITY外のロビー: 部屋作成と公開一覧はGRAVITY内だけの機能なので隠し、
    // 入室コードでの参加とローカルプレイだけを出す。
    function showOutsideLobby() {
        State.isOutside = true;
        setExternalJoinVisible(true);
        ['gravity-join-group', 'create-btn-container', 'room-list-header', 'room-list'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = 'none';
        });
        const label = document.getElementById('external-join-label');
        if (label && State.profile) {
            label.innerText = State.profile.icon + ' ' + State.profile.name + ' として参加（4桁コードを入力）';
        }
        // ローカルプレイ(1人用)もここから選べることを分かりやすくする
        const localBtn = document.getElementById('btn-local-play');
        if (localBtn) {
            localBtn.style.display = 'block';
            localBtn.style.background = '#2a2a35';
            localBtn.style.color = '#fff';
            localBtn.style.borderColor = '#ffcc00';
            localBtn.innerText = 'ローカルでプレイ (1人用・通信なし)';
        }
        showScreen('room');
    }

    // =========================================
    // 1. SDKの初期化と確実なタイムアウト処理
    // =========================================
    async function initSDK() {
        // 入室コードで外部参加済み/照会中ならSDK初期化はしない。
        // 4桁コード照会は非同期なので、照会中にSDKのタイムアウトが
        // ローカルモードへ落として外部接続を止めないようにする。
        if (gameRunPrepared || externalJoinInProgress || State.isExternal || sdkInitStarted) return;
        sdkInitStarted = true;
        if (!window.AgentSDK) {
            console.warn("Gravity SDK not found.");
            fallbackToLocalMode("SDKが見つかりません。");
            return;
        }

        const timeoutPromise = new Promise(resolve => setTimeout(() => resolve('TIMEOUT'), 3000));
        
        try {
            const result = await Promise.race([ window.AgentSDK.user.getMyUserInfo(), timeoutPromise ]);
            if (gameRunPrepared || externalJoinInProgress || State.isExternal) return;

            if (result === 'TIMEOUT') {
                console.warn("SDK Request Timeout.");
                fallbackToLocalMode("通信タイムアウトしました。");
                
            } else if (result && result.errno === 0 && result.data && result.data.user_id) {
                State.userInfo = result.data;
                console.log("SDK User Info:", State.userInfo);
                
                try {
                    const roomRes = await withTimeout(window.AgentSDK.room.getRoomId(), 10000, 'getRoomId');
                    if (roomRes && roomRes.room_id) {
                        // 既存ルームへの自動参加。失敗してもロビーに戻す (A14)
                        await joinExistingRoom(roomRes.room_id, true);
                        return;
                    }
                } catch(e) {
                    console.log("既存のルームIDなし");
                }
                
                showScreen('room');
                refreshRoomList();
                
            } else if (result && result.errno === 0) {
                // シェアページ等では成功扱いでも名前user・user_id:0のダミーが返る。
                // GRAVITY内と誤認すると部屋作成/公開一覧が出て、アプリ外向けの
                // 4桁コード入力が隠れてしまうため、GRAVITY外として起動する。
                console.warn("SDK dummy user (user_id:0), treating as outside GRAVITY:", result.data);
                fallbackToLocalMode("シェアページから開いています。");
            } else {
                console.warn("SDK API Error:", result);
                fallbackToLocalMode("初期化エラーが発生しました。");
            }
        } catch (e) {
            console.error("SDK Initialization Error:", e);
            fallbackToLocalMode("エラーにより通信できません。");
        }
    }

    // =========================================
    // 2. ローカルフォールバック
    // =========================================
    function fallbackToLocalMode(reasonMsg) {
        if (fallbackDone || gameRunPrepared || externalJoinInProgress || State.isExternal) return;
        fallbackDone = true;
        State.isLocalMode = true;
        State.isOutside = true;
        const dummyUserId = Math.floor(Math.random() * 10000);
        // 名前とアイコンはこのあとの入力画面で決める(空欄では進めない)
        State.userInfo = { name: '', user_id: dummyUserId, portrait: '', icon: '' };
        
        window.AgentSDK = window.AgentSDK || {};
        window.AgentSDK.room = {
            create: async () => ({ errno: 0, data: { room_id: 'local_room_' + dummyUserId } }),
            join: async (p) => ({ errno: 0, data: { room_id: p.room_id, max_players: 1, current_player: 1, user_list: [State.userInfo] } }),
            getPublicRoomList: async () => ({ errno: 0, data: { list: [] } }),
            sendMessage: async () => ({ errno: 0 }),
            receiveMessage: () => {},
            exit: async () => ({ errno: 0 }),
            getRoomId: async () => ({ room_id: '' })
        };

        if (msgElement) msgElement.innerText = reasonMsg + " GRAVITY外として起動します";

        // GRAVITY外では、まず名前+アイコンを決めてからロビーへ進む。
        // ローカルプレイへ進む場合もこの画面を通る。
        setTimeout(() => {
            if (gameRunPrepared || externalJoinInProgress || State.isExternal) return;
            showProfileScreen();
        }, 800);
    }

    // =========================================
    // 3. UIのボタンイベントとルーム操作
    // =========================================
    const btnCreatePub = document.getElementById('btn-create-public');
    if (btnCreatePub) btnCreatePub.addEventListener('click', function() { handleCreateRoom(0, this); });
    
    const btnCreatePriv = document.getElementById('btn-create-private');
    if (btnCreatePriv) btnCreatePriv.addEventListener('click', function() { handleCreateRoom(1, this); });

    const btnRefresh = document.getElementById('btn-refresh');
    if (btnRefresh) btnRefresh.addEventListener('click', refreshRoomList);

    const btnLocalPlay = document.getElementById('btn-local-play');
    if (btnLocalPlay) btnLocalPlay.addEventListener('click', () => {
        // GRAVITY外ではローカルプレイも名前+アイコン画面を通してから始める
        if (State.isOutside && !State.profile) {
            pendingAfterProfile = () => {
                State.isLocalMode = true;
                prepareGameRun('local_mode', [State.userInfo]);
            };
            showProfileScreen();
            return;
        }
        State.isLocalMode = true;
        prepareGameRun('local_mode', [State.userInfo]);
    });

    // クリエイティブモード（マップメイク）。SDK連携はOFFで、
    // 遊ぶには一度タイトルに戻る。作成者はGRAVITYで作業している最初の1人。
    function enterCreativeMode() {
        State.isCreative = true;
        State.isLocalMode = true;
        window.__creativeEntry = {
            mode: 'host',
            roomId: null,
            isGravityUser: !State.isOutside && !!State.userInfo
        };
        prepareGameRun('creative_local', [State.userInfo]);
    }
    // GRAVITY側に載っているindex.htmlが古いコピーだとボタンが無いため、
    // 無ければJSで生成してローカルプレイボタンの直後へ挿入する。
    // あわせてロビーパネルをスクロール可能にし、2ボタンが画面外へ
    // はみ出さないようルーム一覧の最小高さを抑える。
    if (!document.getElementById('creative-lobby-style')) {
        const st = document.createElement('style');
        st.id = 'creative-lobby-style';
        st.textContent = '.room-panel{overflow-y:auto;-webkit-overflow-scrolling:touch}'
            + '.room-list-container{min-height:80px}'
            + '#btn-local-play,#btn-creative-mode{flex-shrink:0}';
        document.head.appendChild(st);
    }
    let btnCreativeMode = document.getElementById('btn-creative-mode');
    if (!btnCreativeMode && btnLocalPlay && btnLocalPlay.parentNode) {
        btnCreativeMode = document.createElement('button');
        btnCreativeMode.id = 'btn-creative-mode';
        btnCreativeMode.className = 'btn-secondary';
        btnCreativeMode.style.cssText = 'margin-top:10px;border-color:#ffcc00;color:#ffcc00;'
            + 'background:transparent;border:1px solid #ffcc00;padding:10px 20px;'
            + 'border-radius:20px;cursor:pointer;align-self:center;font-size:14px;'
            + 'width:100%;font-weight:bold;flex-shrink:0';
        btnCreativeMode.textContent = '🛠 クリエイティブモード（マップメイク）';
        btnLocalPlay.parentNode.insertBefore(btnCreativeMode, btnLocalPlay.nextSibling);
    }
    if (btnCreativeMode) btnCreativeMode.addEventListener('click', () => {
        if (State.isOutside && !State.profile) {
            pendingAfterProfile = () => enterCreativeMode();
            showProfileScreen();
            return;
        }
        enterCreativeMode();
    });

    const btnJoinById = document.getElementById('btn-join-by-id');
    if (btnJoinById) {
        btnJoinById.addEventListener('click', async function() {
            if (roomOperationInProgress || gameRunPrepared) return;
            const inputValue = document.getElementById('input-room-id').value.trim();
            if (!inputValue) {
                alert("入室コードを入力してください。");
                return;
            }

            roomOperationInProgress = true;
            const originalText = this.innerText;
            this.innerText = "入室中...";
            this.disabled = true;

            try {
                // 4桁数字は4桁入室コードとしてCloudflareの台帳へ照会する。
                // 英字を含む入力は英字コードとして数字ルームIDへ展開する
                // (展開はゲーム側だけで完結するので、Cloudflareが動かなくても入室できる)。
                // 長い数字は従来通りルームIDとして直接入室する(併用)。
                let inputId = inputValue;
                if (/^[0-9]{4}$/.test(inputValue)) {
                    const resolved = await window.resolveShortCode(inputValue);
                    if (!resolved.roomId) {
                        alert(window.shortCodeErrorMessage(resolved.error));
                        roomOperationInProgress = false;
                        this.innerText = originalText;
                        this.disabled = false;
                        return;
                    }
                    inputId = resolved.roomId;
                } else if (/[A-Za-z]/.test(inputValue)) {
                    const decoded = window.RoomCode.decode(inputValue);
                    if (!decoded) {
                        alert("入室コードの形式が正しくありません。コードを確認するか、ルームIDを直接入力するか、公開ルーム一覧から参加してください。");
                        roomOperationInProgress = false;
                        this.innerText = originalText;
                        this.disabled = false;
                        return;
                    }
                    inputId = decoded;
                }
                const res = await withTimeout(window.AgentSDK.room.join({ room_id: inputId }), 15000, 'join');
                if (res && res.errno === 0) {
                    prepareGameRun(inputId, res.data.user_list);
                } else {
                    alert("入室できませんでした。IDが間違っているか、満室です。");
                    roomOperationInProgress = false;
                    this.innerText = originalText;
                    this.disabled = false;
                }
            } catch(e) {
                console.error("Join Private Room Error:", e);
                alert("通信エラーが発生しました。");
                roomOperationInProgress = false;
                this.innerText = originalText;
                this.disabled = false;
            }
        });
    }

    async function handleCreateRoom(permission, btnElement) {
        if (roomOperationInProgress || gameRunPrepared) return;
        roomOperationInProgress = true;
        if(btnCreatePub) btnCreatePub.disabled = true;
        if(btnCreatePriv) btnCreatePriv.disabled = true;
        const originalText = btnElement.innerHTML;
        btnElement.innerHTML = "作成中...";
        
        const maxPlayers = 10;

        try {
            const res = await withTimeout(window.AgentSDK.room.create({ max_players: maxPlayers, room_permission: permission }), 15000, 'create');
            if (res && res.errno === 0) {
                // ★追加: ルームを作成した場合は isHost フラグを立てる
                State.isHost = true;
                prepareGameRun(res.data.room_id, [State.userInfo]);
            } else {
                alert("ルーム作成に失敗しました: " + (res.errmsg || ''));
                roomOperationInProgress = false;
                resetCreateButtons(originalText, btnElement);
            }
        } catch(e) {
            console.error("Create Room Error:", e);
            roomOperationInProgress = false;
            resetCreateButtons(originalText, btnElement);
        }
    }

    function resetCreateButtons(originalText, btnElement) {
        if(btnCreatePub) btnCreatePub.disabled = false;
        if(btnCreatePriv) btnCreatePriv.disabled = false;
        if(btnElement) btnElement.innerHTML = originalText;
    }

    async function refreshRoomList() {
        if (!roomListContainer || State.isLocalMode) return;
        const generation = ++roomListGeneration;
        roomListContainer.innerHTML = '<div class="empty-text">検索中...</div>';
        try {
            const res = await withTimeout(window.AgentSDK.room.getPublicRoomList(), 10000, 'getPublicRoomList');
            if (generation !== roomListGeneration) return; // より新しい取得が始まっていたら破棄
            if (res && res.errno === 0) {
                const list = res.data.list || [];
                if (list.length === 0) { 
                    roomListContainer.innerHTML = '<div class="empty-text">公開されている部屋がありません。</div>'; 
                    return; 
                }
                roomListContainer.innerHTML = '';
                list.forEach(room => {
                    const item = document.createElement('div'); 
                    item.className = 'room-item';
                    item.innerHTML = `
                        <div class="room-info">
                            <div class="room-id">ID: ${room.room_id}</div>
                            <div class="room-players">Players: ${room.gamer_num} / ${room.max_players}</div>
                        </div>
                        <button class="btn-join" data-roomid="${room.room_id}">参加</button>
                    `;
                    roomListContainer.appendChild(item);
                });
                document.querySelectorAll('.btn-join').forEach(btn => {
                    btn.addEventListener('click', (e) => { 
                        const id = e.target.getAttribute('data-roomid');
                        e.target.innerText = "参加中...";
                        e.target.disabled = true;
                        joinExistingRoom(id); 
                    });
                });
            } else {
                roomListContainer.innerHTML = '<div class="empty-text">リストの取得に失敗しました。</div>';
            }
        } catch(e) {
            if (generation !== roomListGeneration) return;
            console.error(e);
            roomListContainer.innerHTML = '<div class="empty-text">エラーが発生しました。</div>';
        }
    }

    async function joinExistingRoom(roomId, isAutoJoin = false) {
        if (roomOperationInProgress || gameRunPrepared) return;
        roomOperationInProgress = true;
        try {
            const res = await withTimeout(window.AgentSDK.room.join({ room_id: roomId }), 15000, 'join');
            if (res && res.errno === 0) {
                prepareGameRun(roomId, res.data.user_list);
            } else {
                roomOperationInProgress = false;
                // 自動参加の失敗時はローディング画面のまま止まらないようロビーを出す (A14)
                if (!isAutoJoin) alert("ルームへの参加に失敗しました: " + (res.errmsg || '満室または存在しません'));
                showScreen('room');
                refreshRoomList();
            }
        } catch(e) {
            console.error("Join Room Error:", e);
            roomOperationInProgress = false;
            showScreen('room');
            refreshRoomList();
        }
    }

    // =========================================
    // 4. マッチング完了、ゲームスクリプト(loader.js)起動
    // =========================================
    function prepareGameRun(roomId, userList) {
        if (gameRunPrepared) return; // 二重実行で loader を二重に読み込まない (A6)
        gameRunPrepared = true;
        State.currentRoomId = roomId;
        State.roomUsers = userList || [State.userInfo];

        // loader / multiplayer.js の読込前に届いたメッセージを捨てずにキューし、
        // 受信ハンドラが用意できてから順番に配送する (A6)。
        // scene 等の初期化前に配送すると入室処理が例外になるため、
        // loader が初期化完了時に立てる window.__fallGraGameReady も待つ。
        const pendingMessages = [];
        let messagePollTimer = null;

        function canDeliverMessages() {
            return typeof window.onMultiplayerMessage === 'function' && window.__fallGraGameReady === true;
        }
        function deliverMessage(payload) {
            try {
                window.onMultiplayerMessage(payload);
            } catch (e) {
                // 1件の例外で後続のキューが止まらないようにする
                console.error('Multiplayer message handling failed:', e);
            }
        }
        function flushPendingMessages() {
            if (!canDeliverMessages()) return;
            if (messagePollTimer) { clearInterval(messagePollTimer); messagePollTimer = null; }
            while (pendingMessages.length > 0) {
                deliverMessage(pendingMessages.shift());
            }
        }
        function queueMessage(payload) {
            pendingMessages.push(payload);
            if (pendingMessages.length > 1000) pendingMessages.shift(); // 上限 (古いものから破棄)
            if (!messagePollTimer) {
                messagePollTimer = setInterval(flushPendingMessages, 100);
            }
        }

        if (State.isExternal) {
            // 外部参加者はSDKを使わない。通信は external_link.js がCloudflare経由で行う。
            window.sendMultiplayerMessage = async function() {};
        } else window.AgentSDK.room.receiveMessage((payload) => {
            if (canDeliverMessages() && pendingMessages.length === 0) {
                deliverMessage(payload);
            } else {
                queueMessage(payload);
                flushPendingMessages(); // 配送可能なら順序を保ったまま即流す
            }
        });
        
        if (!State.isExternal) window.sendMultiplayerMessage = async function(msgData) {
            if (State.isLocalMode || !State.currentRoomId) return;
            try {
                await window.AgentSDK.room.sendMessage({ message: JSON.stringify(msgData) });
            } catch(e) {
                console.error('Send message failed:', e);
            }
        };
        
        const startupUI = document.getElementById('startup-ui');
        if (startupUI) startupUI.style.display = 'none';
        
        const script = document.createElement('script');
        script.src = "https://namnam2727.github.io/Fall_Gra/loader.js?v=" + new Date().getTime();
        document.body.appendChild(script);
    }


    // =========================================
    // 5. 入室コードで外部から参加(GRAVITYアプリ外)
    // 部屋の作成と4桁コード発行はGRAVITY内プレイヤーが部屋に入った時だけ。
    // ブラウザ側はコードで入室のみ(4桁照会 / 英字コード展開 / ルームID直接)。
    // =========================================
    // profile は {name, icon}。文字列が来た場合は名前として扱う(旧呼び出し互換)。
    async function joinAsExternal(code, profile) {
        if (gameRunPrepared || externalJoinInProgress) return;
        const cleanCode = String(code || '').trim().toUpperCase();
        if (!cleanCode) {
            alert("入室コードを入力してください。");
            return;
        }
        const profileObj = (profile && typeof profile === 'object')
            ? profile
            : { name: profile, icon: State.profile ? State.profile.icon : '' };
        const cleanName = window.ExternalProfile.normalizeName(profileObj.name);
        if (!cleanName) {
            // 名前が空欄のままでは外部参加できない。入力画面へ戻す。
            pendingAfterProfile = (p) => joinAsExternal(cleanCode, p);
            showProfileScreen('ユーザー名を入力してください。');
            return;
        }
        const cleanIcon = window.ExternalProfile.normalizeIcon(profileObj.icon);
        // 照会のawait前に立てる。招待アドレスの自動入室ではSDK初期化と
        // 競合させないため、ここで止める。
        externalJoinInProgress = true;
        const failExternalJoin = (message) => {
            externalJoinInProgress = false;
            alert(message);
            // 部屋が無い/閉じている等で入れなかったら、コード入力や
            // ローカルプレイを選べるロビーへ戻す(部屋の作成はできない)。
            showOutsideLobby();
        };
        let roomId = null;
        if (/^[0-9]{4}$/.test(cleanCode)) {
            const resolved = await window.resolveShortCode(cleanCode);
            if (!resolved.roomId) {
                failExternalJoin(window.shortCodeErrorMessage(resolved.error));
                return;
            }
            roomId = resolved.roomId;
        } else if (/^[0-9]+$/.test(cleanCode)) {
            roomId = cleanCode; // ルームID直接入力
        } else {
            roomId = window.RoomCode.decode(cleanCode);
            if (!roomId) {
                failExternalJoin("入室コードの形式が正しくありません。");
                return;
            }
        }
        // 招待アドレスのルームIDが古い等、GRAVITY側が誰もいない部屋には
        // 外部だけでは入れない。ゲーム画面へ進む前に確認してロビーへ戻す。
        const roomCheck = await window.checkExternalRoom(roomId);
        if (!roomCheck.ok) {
            failExternalJoin(roomCheck.error === 'quota'
                ? window.LinkQuota.MESSAGE
                : roomCheck.error === 'unavailable'
                ? "部屋へ接続できませんでした。通信環境を確認して、もう一度試してください。"
                : "その部屋は閉じているか、GRAVITY側のプレイヤーがいないため入室できません。Android用招待アドレスや入室コードを確認してください。");
            return;
        }
        if (gameRunPrepared) return;
        State.isExternal = true;
        State.isOutside = true;
        State.isLocalMode = false;
        State.joinCode = cleanCode;
        State.profile = { name: cleanName, icon: cleanIcon };
        State.userInfo = {
            name: cleanName,
            user_id: 'ext_' + Math.random().toString(36).slice(2, 10),
            portrait: '',
            icon: cleanIcon
        };
        prepareGameRun(roomId, [State.userInfo]);
    }

    const btnJoinExternal = document.getElementById('btn-join-external');
    if (btnJoinExternal) {
        btnJoinExternal.addEventListener('click', function() {
            const code = document.getElementById('input-join-code').value;
            const name = document.getElementById('input-external-name').value;
            // GRAVITY外では名前+アイコン画面を通ってから参加する。
            // ロビーの名前欄を書き換えた場合はそちらを優先し、アイコンは選択済みのものを使う。
            if (State.isOutside && !State.profile) {
                pendingAfterProfile = (p) => joinAsExternal(code, p);
                showProfileScreen('', name);
                return;
            }
            const icon = State.profile ? State.profile.icon : '';
            joinAsExternal(code, { name: name, icon: icon });
        });
    }

    // 招待アドレス(?room=ルームID)や入室コード(?code=1234)で開かれたら、
    // 名前+アイコン入力のあと、その部屋へ自動で接続する(コード入力は省略)。
    // URLにnameが入っていても入力画面は省略せず、プリフィルだけする。
    // 部屋の作成はできず、GRAVITY側がいない部屋ならロビーへ戻る。
    try {
        const params = new URLSearchParams(window.location.search);
        const roomParam = params.get('room');
        const codeParam = params.get('code');
        const creativeParam = params.get('creative');
        if (creativeParam) {
            // 共同クリエイトの招待アドレス。名前+アイコンのあと、
            // SDKを使わずCloudflare経由でその部屋へ入る。
            pendingInviteCode = creativeParam;
            pendingAfterProfile = () => {
                State.isCreative = true;
                State.isLocalMode = true;
                State.isOutside = true;
                window.__creativeEntry = { mode: 'guest', roomId: creativeParam, isGravityUser: false };
                prepareGameRun(creativeParam, [State.userInfo]);
            };
            showProfileScreen('共同クリエイトの部屋へ入室します。', params.get('name'));
        }
        const inviteCode = creativeParam ? null : (roomParam || codeParam);
        if (inviteCode) {
            pendingInviteCode = inviteCode;
            const codeInput = document.getElementById('input-join-code');
            if (codeInput) codeInput.value = String(inviteCode).toUpperCase();
            const nameParam = params.get('name');
            if (nameParam) {
                const nameInput = document.getElementById('input-external-name');
                if (nameInput) nameInput.value = window.ExternalProfile.normalizeName(nameParam);
            }
            pendingAfterProfile = (profile) => joinAsExternal(pendingInviteCode, profile);
            showProfileScreen('招待された部屋へ入室します。', nameParam);
        }
    } catch (e) { /* URL解析失敗時は通常起動 */ }

    // アプリ開始(招待アドレスで開かれた時は外部参加として扱い、SDK初期化はしない)
    if (!pendingInviteCode) initSDK();
}

// gravity_setup.js の読込が DOMContentLoaded より遅れても起動する
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initGravitySetup);
} else {
    initGravitySetup();
}

