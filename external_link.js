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
//  - 消費削減: Workerが外部参加者数を通知し(welcomeのexternalCountと
//    kind:'external_count')、0人の間はGRAVITY側からCloudflareへの
//    位置・チャット等リレー送信を止める(ハートビートは維持)。
//    0→1人になった瞬間に送信を再開し、pos_req往復で現在位置・マップ・
//    アイテム・ミニゲーム状態を外部参加者へ同期し直す。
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
        'map_propose', 'map_vote', 'map_cancel', 'map_sync_current', 'map_custom_meta'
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
    let quotaStopped = false; // 無料枠超過を検知したら再接続せず表示して止める
    let quotaAnnounced = false;
    let welcomed = false; // welcome受信済み=Worker側にセッションが登録されている
    const welcomeWaiters = [];
    // 接続が切れている間に送ろうとした分を捨てず、再接続後に流す。
    // (切断中に送ったチャットや移動がそのまま消えるのを防ぐ)
    // ただし種類ごとに有効期限を持つ。投票・キャンセル・爆弾などは
    // 申請IDを持たず「今の申請/今の状態」に作用するため、古いまま流すと
    // 別の申請を取り消したり、終わった爆発を再現したりする。
    // 再接続時はpos_reqで現在状態を取り直すので、状態同期系の古い分は
    // 流さず捨てる方が安全。
    const pendingSends = []; // {data, queuedAt}
    const PENDING_TTL_MS = {
        move: 2000,
        chat: 120000,
        // pos_req/item_spawn/item_netは再接続時のpos_req往復で現在分が
        // 届くため、溜まった古い分は流さない(拾われたアイテムや
        // 消えたネットの復活防止)。
        pos_req: 0,
        item_spawn: 0,
        item_net: 0,
        item_bomb: 5000,          // 爆弾の導火は3秒。過ぎたら再現しない
        item_net_trigger: 30000,  // netId指定なので遅れても対象は一意
        item_pickup: 120000,      // アイテムID指定の削除。遅れても正しい
        item_pickup_req: 10000,
        item_pickup_deny: 10000,
        mg_propose: 50000,        // 受付は申請時刻+60秒
        map_propose: 50000,
        mg_vote: 65000,           // _pts照合付きなので受付中なら有効
        map_vote: 65000,
        mg_cancel: 65000,
        map_cancel: 65000,
        mg_vote_request: 65000,
        mg_ready: 8000,           // 開始時刻=最早ready+14秒。古いと開始が過去になる
        mg_sync_state: 30000,
        mg_spectator: 120000,     // 状態値。最新だけ残す
        mg_update_score: 20000,   // ユーザーごとに最新だけ残す
        mg_reply_score: 20000,
        mg_request_score: 15000,
        mg_plugin_sync: 10000,    // 終了通知等が次のゲームに当たらないように
        map_sync_current: 15000,  // 最新だけ残す。古い確定でマップを戻さない
        map_custom_meta: 50000    // 申請受付中なら有効
    };
    function pendingExpired(entry, now) {
        const data = entry.data;
        if (!data || typeof data.type !== 'string') return true;
        const ttl = (data.type in PENDING_TTL_MS) ? PENDING_TTL_MS[data.type] : 15000;
        if (ttl === 0 || now - entry.queuedAt > ttl) return true;
        if (data.type === 'move' && data.timestamp && now - data.timestamp > 2000) return true;
        if ((data.type === 'mg_propose' || data.type === 'map_propose') &&
            data.proposal && typeof data.proposal.timestamp === 'number' &&
            now - data.proposal.timestamp > 50000) return true;
        if (data.type === 'mg_sync_state') {
            if (data.targetEndTime && now > data.targetEndTime) return true;
            if (data.state === 'PROPOSING' && data.proposal &&
                typeof data.proposal.timestamp === 'number' &&
                now - data.proposal.timestamp > 60000) return true;
        }
        return false;
    }
    // 同じ対象の古い分を残しても意味がない種類は最新だけに絞る
    function pendingKey(data) {
        if (!data) return null;
        if (data.type === 'move' || data.type === 'mg_spectator' ||
            data.type === 'map_sync_current' || data.type === 'mg_sync_state') return data.type;
        if (data.type === 'mg_update_score' || data.type === 'mg_reply_score') {
            return data.type + ':' + String(data.userId);
        }
        return null;
    }
    // 申請の取り違え防止: 投票・キャンセルに申請時刻(_pts)を付け、
    // 受信側で今の申請と一致する時だけ通す。旧クライアントは無視する。
    let lastMgProposalTs = null;
    let lastMapProposalTs = null;
    function stampProposalTs(data) {
        if (!data || typeof data.type !== 'string') return;
        const mg = window.MinigameManager;
        const map = window.MapManager;
        if (data.type === 'mg_propose' && data.proposal) {
            lastMgProposalTs = data.proposal.timestamp;
        } else if (data.type === 'mg_vote' || data.type === 'mg_cancel') {
            const ts = (mg && mg.currentProposal) ? mg.currentProposal.timestamp : lastMgProposalTs;
            if (ts != null) { data._pts = ts; lastMgProposalTs = ts; }
        } else if (data.type === 'map_propose' && data.proposal) {
            lastMapProposalTs = data.proposal.timestamp;
        } else if (data.type === 'map_vote' || data.type === 'map_cancel') {
            // map_cancelは送信時点で申請が畳まれているため直近の申請時刻を使う
            const ts = (map && map.currentProposal) ? map.currentProposal.timestamp : lastMapProposalTs;
            if (ts != null) { data._pts = ts; lastMapProposalTs = ts; }
        }
    }
    function proposalTsMatches(data) {
        if (!data || data._pts == null) return true; // 旧クライアント分は従来通り
        if (data.type === 'mg_vote' || data.type === 'mg_cancel') {
            const cur = window.MinigameManager && window.MinigameManager.currentProposal;
            return !!cur && cur.timestamp === data._pts;
        }
        if (data.type === 'map_vote' || data.type === 'map_cancel') {
            const cur = window.MapManager && window.MapManager.currentProposal;
            return !!cur && cur.timestamp === data._pts;
        }
        return true;
    }
    let lastPosReqAt = 0;
    function requestPositionsThrottled() {
        const now = Date.now();
        if (now - lastPosReqAt < 3000) return;
        lastPosReqAt = now;
        if (window.MultiplayerManager) window.MultiplayerManager.requestPositions();
    }
    let lastSendAt = 0;
    let lastRecvAt = 0;
    // 外部参加者数(Worker通知)。null=未確定(welcome前)。
    // GRAVITY側は0人(未確定含む)の間Cloudflareへのリレー送信を止める。
    // 外部参加者自身は常時送る。welcomeの名簿からも数えるので、
    // 通知の無い旧Workerでも入室時点の人数は分かる。
    let externalCount = null;
    let relaySuppressedCount = 0;
    function relayEnabled() {
        if (isExternal()) return true;
        return externalCount !== null && externalCount > 0;
    }
    function setExternalCount(count) {
        if (typeof count !== 'number' || !isFinite(count) || count < 0) return;
        const prev = externalCount;
        externalCount = Math.floor(count);
        if (isExternal()) return;
        if ((prev === null || prev === 0) && externalCount > 0) {
            // 外部参加者が入ってきた: 送信を再開し、現在状態を同期し直す。
            // 自分の位置を送り、pos_reqで相手(外部含む全員)の位置・マップ・
            // アイテム・ミニゲーム状態を取り直す。相手側も入室直後にpos_reqを
            // 送るので、その応答でも位置・マップ等が届く。
            if (window.MultiplayerManager) {
                window.MultiplayerManager.forceSendPos();
                lastPosReqAt = Date.now();
                window.MultiplayerManager.requestPositions();
            }
        } else if (prev !== null && prev > 0 && externalCount === 0) {
            // 外部参加者が全員退出: 送信停止に戻る。切断中に溜まった分も
            // 届ける相手がいないので捨てる(再入室時はpos_reqで取り直す)。
            pendingSends.length = 0;
        }
    }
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

    // 無料枠超過ならメッセージを出して再接続を止める(9時過ぎの自動
    // 再接続はしない)。枠超えでなければ通常の再接続を続ける。
    function checkQuotaAndStop() {
        if (quotaStopped || !window.LinkQuota) return;
        window.LinkQuota.check().then((quota) => {
            if (!quota || quotaStopped) return;
            quotaStopped = true;
            stopped = true;
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
            if (ws) { const old = ws; ws = null; try { old.close(); } catch (e) {} }
            pendingSends.length = 0;
            if (!quotaAnnounced) {
                quotaAnnounced = true;
                log('<span style="color:#ffcc88;">' + window.LinkQuota.MESSAGE + '</span>');
            }
        }).catch(() => {});
    }

    function connect() {
        if (stopped || quotaStopped) return;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
        let socket;
        try {
            socket = new WebSocket(wsUrl());
        } catch (e) {
            scheduleReconnect();
            return;
        }
        ws = socket;
        welcomed = false;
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
            // 切断中に溜まった送信を流す。期限切れは流さない
            // (古い投票・キャンセル・爆弾等が今の状態に当たるのを防ぐ。
            //  現在状態は直後のpos_req往復で取り直す)。
            while (pendingSends.length > 0 && socket.readyState === WebSocket.OPEN) {
                const entry = pendingSends[0];
                if (pendingExpired(entry, Date.now())) { pendingSends.shift(); continue; }
                try {
                    socket.send(JSON.stringify({ kind: 'game', data: entry.data }));
                    pendingSends.shift();
                    lastSendAt = Date.now();
                } catch (e) { break; } // 送れなかった分は次回再接続まで残す
            }
            // 入室・再接続直後に自分の位置と現在の状況を共有し合う。
            // 再接続した側が位置を要求すれば、相手がforceSendPosで答えるので
            // 切断中に相手が移動していても位置が追いつく。
            setTimeout(() => {
                if (window.MultiplayerManager) {
                    lastPosReqAt = Date.now();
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
            welcomed = false;
            // Workerが「同じuidの新しい接続に置き換えた」(4000) と閉じた場合は
            // 再接続しない。再接続すると今度はこちらが相手を置き換え返し、
            // 別タブ・前回検証の残りクライアントと取り合いになって
            // チャットや位置が届いたり届かなかったりする。
            if (lastCloseCode === 4000) { stopped = true; return; }
            // 無料枠超過なら表示して止める。確認結果が出るまでの間は
            // 通常の再接続予約も並行してよい(枠超えなら取り消す)。
            checkQuotaAndStop();
            scheduleReconnect();
        });
        socket.addEventListener('error', () => {
            try { socket.close(); } catch (e) {}
        });
    }

    function scheduleReconnect() {
        if (stopped || quotaStopped || reconnectTimer) return;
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
        // SDK退室時と同じくミニゲーム側にも伝える(外部参加者の退室で
        // リタイア扱い・観戦判定が進まないのを防ぐ)
        if (window.MinigameManager && typeof window.MinigameManager.handlePlayerExit === 'function') {
            window.MinigameManager.handlePlayerExit(user.uid);
        }
    }

    // 再接続時のwelcome名簿で在室者を照合する。切断中に相手が退出して
    // leaveを取りこぼすと、幽霊アバターが残り投票の分母にも入り続けるため、
    // 名簿にいない既知プレイヤーをここで片付ける。
    // GRAVITY側はSDK経由のGRAVITY同士を名簿で消さない(相手のCloudflare
    // 接続だけ落ちている場合がある)ので、外部参加者だけを照合する。
    function reconcileRoster(roster) {
        const ids = new Set((roster || []).map((u) => String(u.uid)));
        if (isExternal()) {
            const mm = window.MultiplayerManager;
            if (mm && mm.otherPlayers) {
                Object.keys(mm.otherPlayers).forEach((id) => {
                    if (!ids.has(id)) {
                        removeRemotePlayer({ uid: id, role: externalIds.has(id) ? 'external' : 'gravity' });
                    }
                });
            }
        } else {
            Array.from(externalIds).forEach((id) => {
                if (!ids.has(id)) removeRemotePlayer({ uid: id, role: 'external' });
            });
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
            welcomed = true;
            while (welcomeWaiters.length > 0) welcomeWaiters.shift()(true);
            if (msg.code) setJoinCode4(msg.code);
            reconcileRoster(msg.roster || []);
            (msg.roster || []).forEach(addRemotePlayer);
            // 外部参加者数を確定させる(旧Workerは名簿から数える)。
            // 0人ならこの後のforceSendPosも含めリレー送信は止まったまま。
            if (typeof msg.externalCount === 'number') {
                setExternalCount(msg.externalCount);
            } else {
                setExternalCount((msg.roster || []).filter((u) => u.role === 'external').length);
            }
            // 相手が再接続してきた場合に備え、自分の位置を送り直す
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
        } else if (msg.kind === 'external_count') {
            setExternalCount(msg.count);
        } else if (msg.kind === 'code') {
            setJoinCode4(msg.code);
        } else if (msg.kind === 'join') {
            // 再接続でもjoinは届く。既知プレイヤーなら入室ログを繰り返さない
            const mm = window.MultiplayerManager;
            const alreadyKnown = !!(msg.user && mm && mm.otherPlayers &&
                mm.otherPlayers[String(msg.user.uid)]);
            addRemotePlayer(msg.user);
            if (!alreadyKnown && msg.user && msg.user.role === 'external') {
                log(`<span style="color:#aaffaa;">[入室] ${msg.user.name || '誰か'} が外部から参加しました。</span>`);
            } else if (!alreadyKnown && isExternal() && msg.user) {
                log(`<span style="color:#aaffaa;">[入室] ${msg.user.name || '誰か'} が参加しました。</span>`);
            }
            if (window.MultiplayerManager) window.MultiplayerManager.forceSendPos();
            // 相手の再接続で取りこぼした状態(アイテム・マップ・ミニゲーム)を
            // pos_req往復で取り直す。連続入室時の嵐は間引きで抑える。
            requestPositionsThrottled();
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
            // 別の申請に対する投票・キャンセルは通さない
            if (!proposalTsMatches(msg.data)) return;
            if (msg.data.type === 'mg_propose' && msg.data.proposal) {
                lastMgProposalTs = msg.data.proposal.timestamp;
            }
            if (msg.data.type === 'map_propose' && msg.data.proposal) {
                lastMapProposalTs = msg.data.proposal.timestamp;
            }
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
            // 切断・再接続中は捨てずに溜める。状態値系は最新だけ残す。
            if (stopped) return;
            const now = Date.now();
            for (let i = pendingSends.length - 1; i >= 0; i--) {
                if (pendingExpired(pendingSends[i], now)) pendingSends.splice(i, 1);
            }
            const key = pendingKey(data);
            if (key) {
                for (let i = pendingSends.length - 1; i >= 0; i--) {
                    if (pendingKey(pendingSends[i].data) === key) pendingSends.splice(i, 1);
                }
            }
            pendingSends.push({ data: data, queuedAt: now });
            if (pendingSends.length > 100) {
                // 上限超過時は、まず捨てても再同期で戻る種類から落とす
                const droppable = ['move', 'mg_plugin_sync', 'mg_update_score', 'mg_reply_score'];
                let idx = pendingSends.findIndex((e) => droppable.indexOf(e.data.type) >= 0);
                if (idx < 0) idx = 0;
                pendingSends.splice(idx, 1);
            }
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
            stampProposalTs(data);
            if (isExternal()) {
                if (data && EXTERNAL_SEND_TYPES.has(data.type)) {
                    sendToLink(data);
                }
                return;
            }
            originalSendData(data);
            if (data && RELAY_TYPES.has(data.type)) {
                // 外部参加者がいない間はCloudflareへ流さない(消費削減)。
                // SDK側の送信は上で済んでいるのでGRAVITY同士は今まで通り。
                // 溜めもしない(外部入室時にpos_req往復で現在状態を同期する)。
                if (!relayEnabled()) { relaySuppressedCount++; return; }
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

    // Worker側に自分のセッションが登録された状態を保証する。
    // オリジナルマップのアップロードは「部屋にGRAVITY接続がある」ことが
    // 条件のため、写真選択等で接続が落ちていた/stoppedになっていた場合は
    // ここで再接続してwelcomeまで待つ。force=trueで既存接続も張り替える
    // (接続は生きているのにサーバー側セッションが無い、という食い違い用)。
    function ensureConnected(timeoutMs, force) {
        if (quotaStopped) return Promise.resolve(false);
        const s = state();
        if (!s.currentRoomId) return Promise.resolve(false);
        if (!force && ws && ws.readyState === WebSocket.OPEN && welcomed) {
            return Promise.resolve(true);
        }
        if (stopped) {
            // pagehideで止まっていても、部屋にいる間は復帰を試みる。
            // 写真選択でpagehideが発火する環境では、止めたままだと
            // 以後のアップロード・外部同期が恒常的に失敗するため。
            stopped = false;
            reconnectCount = 0;
        }
        if (force && ws) {
            const old = ws;
            ws = null;
            welcomed = false;
            if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
            try { old.close(); } catch (e) {}
        }
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        connect();
        if (ws && ws.readyState === WebSocket.OPEN && welcomed) {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            let done = false;
            const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
            welcomeWaiters.push(finish);
            setTimeout(() => finish(!!(ws && ws.readyState === WebSocket.OPEN && welcomed)),
                timeoutMs || 6000);
        });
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
        // (写真選択等でpagehideが発火した場合に備え、復帰時に再接続する)
        if (!window.__externalLinkVisibilityAdded) {
            window.__externalLinkVisibilityAdded = true;
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState !== 'visible') return;
                // 写真選択等でpagehideが発火してstoppedになっていても、
                // 画面に戻って部屋にいるなら再接続する。
                if (stopped && !quotaStopped && state().currentRoomId) {
                    stopped = false;
                    reconnectCount = 0;
                }
                if (!stopped && !ws && !reconnectTimer) connect();
            });
            window.addEventListener('pageshow', () => {
                if (stopped && !quotaStopped && state().currentRoomId) {
                    stopped = false;
                    reconnectCount = 0;
                }
                if (!stopped && !ws && !reconnectTimer) connect();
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
        ensureConnected: ensureConnected,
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
                quotaStopped: quotaStopped,
                pendingSends: pendingSends.length,
                externalCount: externalCount,
                relayEnabled: relayEnabled(),
                relaySuppressedCount: relaySuppressedCount,
                lastSendAt: lastSendAt,
                lastRecvAt: lastRecvAt,
                wrapped: !!(window.MultiplayerManager && window.MultiplayerManager.__externalLinkWrapped),
                isExternal: isExternal()
            };
        }
    };
})();
