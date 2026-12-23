// =====================================
// external_link.js
// GRAVITYアプリ外の人が招待コードで部屋に参加するための橋渡し(二重接続方式)。
//
//  - GRAVITY内プレイヤー: 今まで通りSDKで通信し、並行してCloudflareへも接続する。
//    自分の送信はSDKへ送ったうえで、Cloudflareへも投げる(返事は待たない)。
//    Cloudflare側が外部参加者へだけ届けるので、GRAVITY同士の通信は今までと変わらない。
//  - 外部参加者: Cloudflareだけに接続する。移動とチャットを送り、
//    他の人の移動・チャット・マップ変更などを受け取る。
//  - Cloudflareが落ちてもGRAVITY内のプレイはそのまま続く(外部だけ切れる)。
//
// 試作範囲: 外部参加者は歩き回ってチャットできる。ミニゲーム申請・投票には参加しない。
// =====================================

(function () {
    const LINK_BASE = 'https://fall-gras-link.namnam2727.workers.dev';
    const LINK_WS = 'wss://fall-gras-link.namnam2727.workers.dev/ws';

    // GRAVITY側から外部参加者へ中継するもの(Worker側の許可リストと合わせる)
    const RELAY_TYPES = new Set([
        'move', 'chat', 'pos_req', 'mg_spectator',
        'map_propose', 'map_vote', 'map_cancel', 'map_sync_current',
        'item_spawn', 'item_pickup', 'item_net', 'item_net_trigger', 'item_bomb'
    ]);
    // 外部参加者が送れるもの
    const EXTERNAL_SEND_TYPES = new Set(['move', 'chat', 'pos_req', 'mg_spectator']);

    const externalIds = new Set(); // 外部参加者のuid(投票の分母から外すために使う)
    window.__isExternalPlayerId = function (id) { return externalIds.has(String(id)); };

    let ws = null;
    let heartbeatTimer = null;
    let reconnectTimer = null;
    let reconnectCount = 0;
    let stopped = false;
    let inviteCode = null;
    let inviteExpiresAt = 0;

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
        if (isExternal()) {
            params.set('role', 'external');
            params.set('code', state().inviteCode || '');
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

        socket.addEventListener('open', () => {
            reconnectCount = 0;
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(() => {
                if (socket.readyState === WebSocket.OPEN) {
                    try { socket.send(JSON.stringify({ kind: 'ping' })); } catch (e) {}
                }
            }, 25000);
            // 入室直後に自分の位置と現在の状況を共有し合う
            setTimeout(() => {
                if (window.MultiplayerManager) {
                    window.MultiplayerManager.requestPositions();
                    window.MultiplayerManager.forceSendPos();
                }
            }, 600);
        });

        socket.addEventListener('message', (event) => {
            let msg;
            try { msg = JSON.parse(event.data); } catch (e) { return; }
            if (!msg || typeof msg !== 'object') return;
            handleLinkMessage(msg);
        });

        socket.addEventListener('close', () => {
            if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
            if (ws === socket) ws = null;
            scheduleReconnect();
        });
        socket.addEventListener('error', () => {
            try { socket.close(); } catch (e) {}
        });
    }

    function scheduleReconnect() {
        if (stopped || reconnectTimer) return;
        // 外部参加者は招待コードの期限内だけ再接続を試みる。
        // GRAVITY側は部屋にいる間、間隔を空けて試み続ける(失敗しても本編は続く)。
        reconnectCount++;
        const maxTries = isExternal() ? 10 : 60;
        if (reconnectCount > maxTries) {
            if (isExternal()) {
                log('<span style="color:#ffaaaa;">部屋との接続が切れました。招待コードが期限切れか、部屋が閉じた可能性があります。</span>');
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

    function handleLinkMessage(msg) {
        if (msg.kind === 'welcome') {
            (msg.roster || []).forEach(addRemotePlayer);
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
            // 外部参加者はミニゲームの申請・投票を受け取らない(今回の試作範囲外)
            if (isExternal() && msg.data.type.startsWith('mg_') && msg.data.type !== 'mg_spectator') return;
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
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(JSON.stringify({ kind: 'game', data: data }));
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

    // 招待コードの発行と表示(GRAVITY側のみ)。メンバーリストの中に置く。
    function setupInviteUI() {
        if (isExternal() || state().isLocalMode) return;
        const memberWindow = document.getElementById('member-window');
        if (!memberWindow || document.getElementById('external-invite-area')) return;

        const area = document.createElement('div');
        area.id = 'external-invite-area';
        area.style.cssText = 'padding: 10px 15px; border-bottom: 1px solid rgba(255,255,255,0.2); font-family: sans-serif;';
        area.innerHTML = `
            <div style="color:#fff; font-size:13px; margin-bottom:6px;">GRAVITYアプリ外の人を招待</div>
            <div style="display:flex; gap:8px; align-items:center;">
                <button id="external-invite-btn" style="background:#e94560; color:white; border:none; padding:6px 12px; border-radius:6px; font-weight:bold; cursor:pointer; font-size:13px;">招待コードを発行</button>
                <span id="external-invite-code" style="color:#ffcc00; font-size:18px; font-weight:bold; letter-spacing:2px;"></span>
                <button id="external-invite-copy" style="display:none; background:#4CAF50; color:white; border:none; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px; font-weight:bold;">コピー</button>
            </div>
            <div id="external-invite-note" style="color:#aaa; font-size:11px; margin-top:6px;"></div>
        `;
        const header = memberWindow.querySelector('.member-header');
        if (header) {
            memberWindow.insertBefore(area, header);
        } else {
            memberWindow.appendChild(area);
        }

        const btn = area.querySelector('#external-invite-btn');
        const codeEl = area.querySelector('#external-invite-code');
        const copyBtn = area.querySelector('#external-invite-copy');
        const noteEl = area.querySelector('#external-invite-note');

        btn.addEventListener('click', async () => {
            btn.disabled = true;
            btn.innerText = '発行中...';
            try {
                const res = await fetch(LINK_BASE + '/invite', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ roomId: state().currentRoomId })
                });
                const data = await res.json();
                if (data && data.ok) {
                    inviteCode = data.code;
                    inviteExpiresAt = data.expiresAt;
                    codeEl.innerText = inviteCode;
                    copyBtn.style.display = '';
                    const remainMin = Math.max(1, Math.round((inviteExpiresAt - Date.now()) / 60000));
                    noteEl.innerText = `このコードを渡すと、アプリ外の人がこの部屋に入れます（あと約${remainMin}分有効）。`;
                    btn.innerText = '招待コードを再表示';
                } else {
                    noteEl.innerText = '発行に失敗しました。少し待ってからもう一度押してください。';
                    btn.innerText = '招待コードを発行';
                }
            } catch (e) {
                noteEl.innerText = '発行に失敗しました。通信環境を確認してください。';
                btn.innerText = '招待コードを発行';
            }
            btn.disabled = false;
        });

        copyBtn.addEventListener('click', () => {
            if (!inviteCode) return;
            const textArea = document.createElement('textarea');
            textArea.value = inviteCode;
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
    }

    // 外部参加者はミニゲーム申請・マップ変更申請をしないので、そのボタンを隠す。
    function hideProposeButtonsForExternal() {
        if (!isExternal()) return;
        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) mapBtn.style.display = 'none';
        document.querySelectorAll('div, button').forEach((el) => {
            if (el.childElementCount === 0 && el.innerText === 'ミニゲーム') {
                el.style.display = 'none';
            }
        });
    }

    window.initExternalLink = function () {
        const s = state();
        if (s.isLocalMode) return; // 1人用では接続しない
        if (!s.isExternal && !s.currentRoomId) return;
        wrapSendData();
        setupInviteUI();
        hideProposeButtonsForExternal();
        connect();
        // バックグラウンド移行は退室扱い(既存仕様)。外部接続も閉じる。
        window.addEventListener('pagehide', () => {
            stopped = true;
            if (ws) { try { ws.close(); } catch (e) {} }
        });
    };

    window.ExternalLink = {
        isExternalId: function (id) { return externalIds.has(String(id)); },
        getInviteCode: function () { return inviteCode; }
    };
})();
