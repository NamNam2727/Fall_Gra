// =====================================
// external_link.js
// GRAVITYアプリ外の人が4桁入室コードで部屋に参加するための橋渡し(二重接続方式)。
//  部屋の作成と4桁コード発行はGRAVITY内プレイヤーが部屋に入った時だけ行われる。
//  Cloudflareの台帳が「4桁コード -> ルームID」を覚え、部屋主は不要。
//  英字コード(数字ルームIDの32進数表現)はフォールバックとして残り、
//  変換・展開はゲーム側で完結するのでCloudflareが落ちても使える。
//
//  - GRAVITY内プレイヤー: 今まで通りSDKで通信し、並行してCloudflareへも接続する。
//    自分の送信はSDKへ送ったうえで、Cloudflareへも投げる(返事は待たない)。
//    Cloudflare側が外部参加者へだけ届けるので、GRAVITY同士の通信は今までと変わらない。
//  - 外部参加者: Cloudflareだけに接続する。移動・チャット・ミニゲームの
//    申請/投票/スコア/固有同期・アイテム使用を送り、他の人のそれらと
//    マップ変更などを受け取る(マップ変更の申請だけは外部からはしない)。
//  - Cloudflareが落ちてもGRAVITY内のプレイはそのまま続く(外部だけ切れる)。
//
// 外部参加者もミニゲームに本参加できる(申請・投票・プレイ・結果まで同期)。
// =====================================

(function () {
    const LINK_WS = window.__fallGraLinkWs || 'wss://fall-gras-link.namnam2727.workers.dev/ws';

    // ミニゲーム同期一式(申請・投票・カウントダウン・スコア・固有同期・観戦)
    const MINIGAME_TYPES = [
        'mg_propose', 'mg_vote', 'mg_vote_request', 'mg_cancel', 'mg_ready',
        'mg_sync_state', 'mg_spectator', 'mg_update_score', 'mg_request_score',
        'mg_reply_score', 'mg_plugin_sync'
    ];
    const ITEM_TYPES = [
        'item_spawn', 'item_pickup', 'item_pickup_req', 'item_pickup_deny',
        'item_net', 'item_net_trigger', 'item_bomb'
    ];
    // GRAVITY側から外部参加者へ中継するもの(Worker側の許可リストと合わせる)
    const RELAY_TYPES = new Set([
        'move', 'chat', 'pos_req', ...MINIGAME_TYPES, ...ITEM_TYPES,
        'map_propose', 'map_vote', 'map_cancel', 'map_sync_current'
    ]);
    // 外部参加者が送れるもの(マップ変更の申請・投票だけは外部からはしない)
    const EXTERNAL_SEND_TYPES = new Set([
        'move', 'chat', 'pos_req', ...MINIGAME_TYPES, ...ITEM_TYPES
    ]);

    const externalIds = new Set(); // 外部参加者のuid(マップ変更投票の分母から外すために使う)
    window.__isExternalPlayerId = function (id) { return externalIds.has(String(id)); };

    let ws = null;
    let heartbeatTimer = null;
    let reconnectTimer = null;
    let reconnectCount = 0;
    let connectCount = 0;
    let closeCount = 0;
    let lastCloseCode = null;
    let stopped = false;
    // 接続が切れている間に送ろうとした分を捨てず、再接続後に流す。
    // (切断中に送ったチャットや移動がそのまま消えるのを防ぐ)
    const pendingSends = [];
    let lastSendAt = 0;
    let lastRecvAt = 0;
    let joinCode = null; // 数字ルームIDから変換した英字コード(フォールバック)
    let joinCode4 = null; // Cloudflare台帳が発行した4桁入室コード(主表示)
    let codeAnnounced = false;

    function state() { return window.GameState || {}; }
    function isExternal() { return !!state().isExternal; }
    function myInfo() { return state().userInfo || {}; }
    function log(html) {
        if (typeof window.addLog === 'function') window.addLog(html, 'sys');
    }

    function wsUrl() {
        const info = myInfo();
        const params = new URLSearchParams();
        params.set('uid', String(info.user_id));
        params.set('name', info.name || info.user_name || 'Player');
        if (info.portrait) params.set('portrait', info.portrait);
        // GRAVITY外で選んだアイコン(絵文字)。相手のメンバーリスト等に出る。
        if (info.icon) params.set('icon', info.icon);
        if (isExternal()) {
            params.set('role', 'external');
            params.set('room', state().currentRoomId || '');
        } else {
            params.set('role', 'gravity');
            params.set('room', state().currentRoomId || '');
        }
        return LINK_WS + '?' + params.toString();
    }

    function connect() {
        if (stopped) return;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
        let socket;
        try {
            socket = new WebSocket(wsUrl());
        } catch (e) {
            scheduleReconnect();
            return;
        }
        ws = socket;
        connectCount++;

        socket.addEventListener('open', () => {
            if (ws !== socket) return; // 置き換え済みの古い接続は無視する
            reconnectCount = 0;
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            // タイマーが間引かれる環境でもWorker側の無通信切断に当たらないよう短めに送る
            heartbeatTimer = setInterval(() => {
                if (socket.readyState === WebSocket.OPEN) {
                    try { socket.send(JSON.stringify({ kind: 'ping' })); } catch (e) {}
                }
            }, 10000);
            // 切断中に溜まった送信を流す。ただし古いmoveは流さない
            // (直後のforceSendPosで現在の絶対座標が届くため、古い位置を
            //  一瞬でも表示させない)。
            while (pendingSends.length > 0 && socket.readyState === WebSocket.OPEN) {
                const data = pendingSends.shift();
                if (data && data.type === 'move' && data.timestamp &&
                    Date.now() - data.timestamp > 2000) continue;
                try {
                    socket.send(JSON.stringify({ kind: 'game', data: data }));
                    lastSendAt = Date.now();
                } catch (e) { break; }
            }
            // 入室・再接続直後に自分の位置と現在の状況を共有し合う。
            // 再接続した側が位置を要求すれば、相手がforceSendPosで答えるので
            // 切断中に相手が移動していても位置が追いつく。
            setTimeout(() => {
                if (window.MultiplayerManager) {
                    window.MultiplayerManager.requestPositions();
                    window.MultiplayerManager.forceSendPos();
                }
            }, 600);
        });

        socket.addEventListener('message', (event) => {
            if (ws !== socket) return; // 置き換え済みの古い接続は無視する
            lastRecvAt = Date.now();
            let msg;
            try { msg = JSON.parse(event.data); } catch (e) { return; }
            if (!msg || typeof msg !== 'object') return;
            handleLinkMessage(msg);
        });

        socket.addEventListener('close', (event) => {
            closeCount++;
            lastCloseCode = event && typeof event.code === 'number' ? event.code : null;
            // 自分より新しい接続が既にある場合、古い接続の切断で再接続を
            // 予約すると、新しい接続をWorker側で置き換え返してしまい、
            // 同じuid同士で接続を取り合うループになる。古い接続は無視する。
            if (ws !== socket) return;
            if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
            ws = null;
            // Workerが「同じuidの新しい接続に置き換えた」(4000) と閉じた場合は
            // 再接続しない。再接続すると今度はこちらが相手を置き換え返し、
            // 別タブ・前回検証の残りクライアントと取り合いになって
            // チャットや位置が届いたり届かなかったりする。
            if (lastCloseCode === 4000) { stopped = true; return; }
            scheduleReconnect();
        });
        socket.addEventListener('error', () => {
            try { socket.close(); } catch (e) {}
        });
    }

    function scheduleReconnect() {
        if (stopped || reconnectTimer) return;
        // 外部参加者は入室コードが有効な間だけ再接続を試みる。
        // GRAVITY側は部屋にいる間、間隔を空けて試み続ける(失敗しても本編は続く)。
        reconnectCount++;
        const maxTries = isExternal() ? 10 : 60;
        if (reconnectCount > maxTries) {
            if (isExternal()) {
                log('<span style="color:#ffaaaa;">部屋との接続が切れました。入室コードが間違っているか、部屋が閉じた可能性があります。</span>');
            }
            return;
        }
        const delay = Math.min(30000, 2000 * reconnectCount);
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
        }, delay);
    }

    function addRemotePlayer(user) {
        if (!user || user.uid == null) return;
        if (String(user.uid) === String(myInfo().user_id)) return;
        // GRAVITY同士はSDKの入室通知で登録済み。二重登録しない。
        if (!isExternal() && user.role === 'gravity') return;
        if (user.role === 'external') externalIds.add(String(user.uid));
        if (window.MultiplayerManager) {
            window.MultiplayerManager.addPlayer({
                user_id: user.uid,
                user_name: user.name || 'Player',
                portrait: user.portrait || '',
                icon: user.icon || '',
                isExternal: user.role === 'external'
            });
            const entry = window.MultiplayerManager.otherPlayers[String(user.uid)];
            if (entry) entry.isExternal = user.role === 'external';
        }
    }

    function removeRemotePlayer(user) {
        if (!user || user.uid == null) return;
        if (!isExternal() && user.role === 'gravity') return;
        externalIds.delete(String(user.uid));
        if (window.MultiplayerManager) {
            window.MultiplayerManager.removePlayer({ user_id: user.uid });
        }
        if (window.MapManager && typeof window.MapManager.handlePlayerExit === 'function') {
            window.MapManager.handlePlayerExit(user.uid);
        }
    }

    function setJoinCode4(code) {
        if (!code || !/^[0-9]{4}$/.test(String(code))) return;
        joinCode4 = String(code);
        window.__joinCode4 = joinCode4;
        updateJoinCodeUI();
        const memberText = document.getElementById('member-room-id-text');
        if (memberText) memberText.innerText = joinCode4;
        if (!isExternal() && !codeAnnounced) {
            codeAnnounced = true;
            window.__joinCodeAnnounced = true;
            log(`<span style="color:#00ffff;">入室コードは「${joinCode4}」です。右側のメンバーリストからコピーできます。</span>`);
        }
    }

    function handleLinkMessage(msg) {
        if (msg.kind === 'welcome') {
            if (msg.code) setJoinCode4(msg.code);
            (msg.roster || []).forEach(addRemotePlayer);
            // 相手が再接続してきた場合に備え、自分の位置を送り直す
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
        } else if (msg.kind === 'code') {
            setJoinCode4(msg.code);
        } else if (msg.kind === 'join') {
            addRemotePlayer(msg.user);
            if (msg.user && msg.user.role === 'external') {
                log(`<span style="color:#aaffaa;">[入室] ${msg.user.name || '誰か'} が外部から参加しました。</span>`);
            } else if (isExternal() && msg.user) {
                log(`<span style="color:#aaffaa;">[入室] ${msg.user.name || '誰か'} が参加しました。</span>`);
            }
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
        } else if (msg.kind === 'leave') {
            removeRemotePlayer(msg.user);
            if (msg.user && (msg.user.role === 'external' || isExternal())) {
                log(`<span style="color:#ffaaaa;">[退室] ${msg.user.name || '誰か'} が退出しました。</span>`);
            }
        } else if (msg.kind === 'closed') {
            stopped = true;
            log('<span style="color:#ffaaaa;">GRAVITY側のプレイヤーが全員退出したため、部屋が閉じました。</span>');
        } else if (msg.kind === 'game') {
            if (!msg.data || typeof msg.data.type !== 'string') return;
            if (typeof window.onMultiplayerMessage === 'function') {
                window.onMultiplayerMessage({
                    type: 'aitools_game_sendmsg',
                    data: {
                        user_id: msg.from,
                        user_name: msg.name,
                        msg_data: JSON.stringify(msg.data)
                    }
                });
            }
        }
    }

    function sendToLink(data) {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            // 切断・再接続中は捨てずに溜める。moveは最新だけ残せばよい。
            if (stopped) return;
            if (data && data.type === 'move') {
                const idx = pendingSends.findIndex((d) => d && d.type === 'move');
                if (idx >= 0) pendingSends.splice(idx, 1);
            }
            pendingSends.push(data);
            if (pendingSends.length > 100) pendingSends.shift();
            if (!ws && !reconnectTimer) connect();
            return;
        }
        try {
            ws.send(JSON.stringify({ kind: 'game', data: data }));
            lastSendAt = Date.now();
        } catch (e) { /* 送れなくても本編は止めない */ }
    }

    // 送信の橋渡し: 既存のsendDataを包む。
    // GRAVITY側はSDK送信を今まで通り行い、並行してCloudflareへも投げる。
    // 外部参加者はCloudflareへだけ送る。
    function wrapSendData() {
        const mm = window.MultiplayerManager;
        if (!mm || mm.__externalLinkWrapped) return;
        mm.__externalLinkWrapped = true;
        const originalSendData = mm.sendData.bind(mm);
        mm.sendData = function (data) {
            if (isExternal()) {
                if (data && EXTERNAL_SEND_TYPES.has(data.type)) {
                    sendToLink(data);
                }
                return;
            }
            originalSendData(data);
            if (data && RELAY_TYPES.has(data.type)) {
                sendToLink(data);
            }
        };
    }

    // 入室コードの表示(GRAVITY側のみ)。メンバーリストの中に置く。
    // コードは部屋に入った時に自動で発行され、welcomeで届く。
    function updateJoinCodeUI() {
        const codeEl = document.getElementById('external-join-code');
        const copyBtn = document.getElementById('external-join-copy');
        const noteEl = document.getElementById('external-join-note');
        const displayCode = joinCode4 || joinCode;
        if (codeEl && displayCode) codeEl.innerText = displayCode;
        if (copyBtn && displayCode) copyBtn.style.display = '';
        if (noteEl && displayCode) {
            noteEl.innerText = 'このコードを伝えると、GRAVITY内でもアプリ外のブラウザでも入室できます。';
        } else if (codeEl && !displayCode) {
            codeEl.innerText = String(state().currentRoomId || '');
            codeEl.style.fontSize = '14px';
            if (noteEl) noteEl.innerText = 'ルームIDを伝えて入室してもらってください。';
        }
    }

    function setupInviteUI() {
        if (isExternal() || state().isLocalMode) return;
        // 英字コードは数字ルームIDからその場で変換する(Cloudflare不要のフォールバック)
        if (window.RoomCode) joinCode = window.RoomCode.encode(state().currentRoomId);
        // メンバーリスト上部(world.js)で入室コードの表示・コピーをするようになったため、
        // 同じコードの招待エリアは重ねて作らない
        if (document.getElementById('member-room-info')) return;
        const memberWindow = document.getElementById('member-window');
        if (!memberWindow || document.getElementById('external-invite-area')) return;

        const area = document.createElement('div');
        area.id = 'external-invite-area';
        area.style.cssText = 'padding: 10px 15px; border-bottom: 1px solid rgba(255,255,255,0.2); font-family: sans-serif;';
        area.innerHTML = `
            <div style="color:#fff; font-size:13px; margin-bottom:6px;">入室コード（アプリ外の人も参加できます）</div>
            <div style="display:flex; gap:8px; align-items:center;">
                <span id="external-join-code" style="color:#ffcc00; font-size:22px; font-weight:bold; letter-spacing:3px;"></span>
                <button id="external-join-copy" style="display:none; background:#4CAF50; color:white; border:none; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px; font-weight:bold;">コピー</button>
            </div>
            <div id="external-join-note" style="color:#aaa; font-size:11px; margin-top:6px;"></div>
        `;
        const header = memberWindow.querySelector('.member-header');
        if (header) {
            memberWindow.insertBefore(area, header);
        } else {
            memberWindow.appendChild(area);
        }

        const copyBtn = area.querySelector('#external-join-copy');
        copyBtn.addEventListener('click', () => {
            const displayCode = joinCode4 || joinCode;
            if (!displayCode) return;
            const textArea = document.createElement('textarea');
            textArea.value = displayCode;
            textArea.style.position = 'fixed';
            textArea.style.left = '-9999px';
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();
            try {
                document.execCommand('copy');
                copyBtn.innerText = 'コピー完了!';
                setTimeout(() => { copyBtn.innerText = 'コピー'; }, 2000);
            } catch (e) { /* 手で写してもらう */ }
            document.body.removeChild(textArea);
        });
        updateJoinCodeUI();
    }

    // 外部参加者はマップ変更の申請をしないので、そのボタンだけ隠す。
    // ミニゲーム申請ボタンは外部参加者も使える。
    function hideProposeButtonsForExternal() {
        if (!isExternal()) return;
        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) mapBtn.style.display = 'none';
    }

    window.initExternalLink = function () {
        const s = state();
        if (s.isLocalMode && !s.isExternal) return; // 1人用では接続しない(外部参加者は接続する)
        if (!s.isExternal && !s.currentRoomId) return;
        wrapSendData();
        setupInviteUI();
        hideProposeButtonsForExternal();
        connect();
        // 非アクティブ中に接続が落ちていたら、復帰時に再接続を試みる。
        // (pagehideで退室した場合は stopped のまま再接続しない)
        if (!window.__externalLinkVisibilityAdded) {
            window.__externalLinkVisibilityAdded = true;
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState !== 'visible' || stopped) return;
                if (!ws && !reconnectTimer) connect();
            });
        }
        // バックグラウンド移行は退室扱い(既存仕様)。外部接続も閉じる。
        window.addEventListener('pagehide', () => {
            stopped = true;
            if (ws) { try { ws.close(); } catch (e) {} }
        });
    };

    // 外部参加者は静止中も定期的に位置を送る。相手が切断・再接続しても
    // 次の定期送信で位置が追いつく(移動時だけの送信だと取りこぼす)。
    setInterval(() => {
        if (stopped || !isExternal()) return;
        if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
    }, 5000);

    window.ExternalLink = {
        isExternalId: function (id) { return externalIds.has(String(id)); },
        getJoinCode: function () { return joinCode; },
        getJoinCode4: function () { return joinCode4; },
        getDiagnostics: function () {
            return {
                readyState: ws ? ws.readyState : -1,
                reconnectCount: reconnectCount,
                connectCount: connectCount,
                closeCount: closeCount,
                lastCloseCode: lastCloseCode,
                stopped: stopped,
                pendingSends: pendingSends.length,
                lastSendAt: lastSendAt,
                lastRecvAt: lastRecvAt,
                wrapped: !!(window.MultiplayerManager && window.MultiplayerManager.__externalLinkWrapped),
                isExternal: isExternal()
            };
        }
    };
})();
