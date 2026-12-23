// =====================================
// sound.js
// 効果音（WebAudio合成・外部ファイルなし）
// ★ 音が出ない環境でもゲームが壊れないよう、全処理を try/catch で守る
// ★ iPhone/GRAVITY WebView 対策: 最初のタップ等のユーザー操作で
//   AudioContext を生成・resume する
// ★ ON/OFF・音量は localStorage に保存。設定UIは左上（マップ変更ボタンの下）
// =====================================

(function() {
    'use strict';

    var LS_ENABLED = 'fallgra_sfx_enabled';
    var LS_VOLUME = 'fallgra_sfx_volume';

    var enabled = true;
    var volume = 0.7;
    try {
        var e = localStorage.getItem(LS_ENABLED);
        if (e !== null) enabled = (e === '1');
        var v = parseFloat(localStorage.getItem(LS_VOLUME));
        if (isFinite(v)) volume = Math.min(1, Math.max(0, v));
    } catch (err) { /* localStorage不可でも既定値で動く */ }

    var ctx = null;
    var master = null;
    var noiseBuffer = null;

    function ensureContext() {
        if (ctx) return ctx;
        try {
            var AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            ctx = new AC();
            master = ctx.createGain();
            master.gain.value = volume;
            master.connect(ctx.destination);
            // ノイズ用バッファ（爆発・着地・ペイント等）
            var len = Math.floor(ctx.sampleRate * 1.0);
            noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
            var data = noiseBuffer.getChannelData(0);
            for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        } catch (err) {
            ctx = null;
            master = null;
        }
        return ctx;
    }

    function unlock() {
        if (!enabled) return;
        var c = ensureContext();
        if (c && c.state === 'suspended') {
            try { c.resume(); } catch (err) {}
        }
    }

    // 最初のユーザー操作で有効化（iOSは操作なしに音を出せない）
    ['pointerdown', 'touchstart', 'mousedown', 'keydown'].forEach(function(ev) {
        document.addEventListener(ev, unlock, { passive: true });
    });

    // ---- 合成プリミティブ ----
    // tone: 周波数 f0→f1 へ滑る単音。delay秒後に開始
    function tone(f0, f1, dur, type, vol, delay) {
        var t = ctx.currentTime + (delay || 0);
        var osc = ctx.createOscillator();
        var g = ctx.createGain();
        osc.type = type || 'sine';
        osc.frequency.setValueAtTime(Math.max(20, f0), t);
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        osc.connect(g);
        g.connect(master);
        osc.start(t);
        osc.stop(t + dur + 0.02);
    }

    // noise: フィルタ付きノイズ。freq0→freq1 へ掃引
    function noise(dur, freq0, freq1, vol, delay, filterType) {
        var t = ctx.currentTime + (delay || 0);
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;
        src.loop = true;
        var filter = ctx.createBiquadFilter();
        filter.type = filterType || 'lowpass';
        filter.frequency.setValueAtTime(freq0, t);
        filter.frequency.exponentialRampToValueAtTime(Math.max(30, freq1), t + dur);
        var g = ctx.createGain();
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        src.connect(filter);
        filter.connect(g);
        g.connect(master);
        src.start(t);
        src.stop(t + dur + 0.02);
    }

    // ---- 効果音レシピ（vol は相対音量。opts.gain で全体を増減）----
    var RECIPES = {
        // 操作
        jump: function(v) { tone(300, 720, 0.16, 'sine', 0.20 * v); },
        land: function(v) { noise(0.09, 500, 120, 0.22 * v); tone(140, 70, 0.09, 'sine', 0.14 * v); },
        fall: function(v) { tone(900, 180, 0.45, 'sine', 0.20 * v); },

        // アイテム
        itemGet: function(v) { tone(880, 880, 0.07, 'square', 0.08 * v); tone(1318, 1318, 0.12, 'square', 0.08 * v, 0.07); },
        useFly: function(v) { noise(0.45, 400, 2400, 0.16 * v, 0, 'bandpass'); tone(520, 1040, 0.35, 'sine', 0.10 * v); },
        useBomb: function(v) { tone(220, 110, 0.14, 'triangle', 0.22 * v); noise(0.06, 900, 300, 0.10 * v); },
        useNet: function(v) { noise(0.22, 2600, 700, 0.16 * v, 0, 'bandpass'); },
        explosion: function(v) {
            noise(0.7, 3200, 60, 0.55 * v);
            tone(120, 32, 0.65, 'sine', 0.50 * v);
        },
        netCaught: function(v) { tone(660, 220, 0.28, 'square', 0.10 * v); noise(0.18, 1800, 500, 0.12 * v, 0, 'bandpass'); },
        netFree: function(v) { tone(440, 880, 0.18, 'sine', 0.16 * v); },

        // ミニゲーム
        propose: function(v) { tone(784, 784, 0.10, 'sine', 0.18 * v); tone(1046, 1046, 0.16, 'sine', 0.18 * v, 0.11); },
        vote: function(v) { tone(660, 990, 0.10, 'sine', 0.16 * v); },
        count: function(v) { tone(440, 440, 0.14, 'square', 0.12 * v); },
        start: function(v) { tone(880, 880, 0.35, 'square', 0.14 * v); tone(1320, 1320, 0.35, 'sine', 0.12 * v); },
        coin: function(v) { tone(1568, 1568, 0.06, 'square', 0.07 * v); tone(2093, 2093, 0.14, 'square', 0.07 * v, 0.05); },
        crownGet: function(v) {
            [523, 659, 784, 1046].forEach(function(f, i) { tone(f, f, 0.16, 'triangle', 0.20 * v, i * 0.09); });
        },
        crownLost: function(v) {
            [784, 659, 523, 392].forEach(function(f, i) { tone(f, f, 0.16, 'triangle', 0.18 * v, i * 0.09); });
        },
        paint: function(v) { noise(0.05, 1400, 900, 0.05 * v, 0, 'bandpass'); },
        score: function(v) { tone(1046, 1046, 0.08, 'sine', 0.10 * v); },
        checkpoint: function(v) { tone(784, 784, 0.09, 'square', 0.09 * v); tone(1175, 1175, 0.18, 'square', 0.09 * v, 0.09); },
        retire: function(v) { tone(392, 130, 0.55, 'sawtooth', 0.10 * v); },
        result1: function(v) {
            [523, 659, 784, 1046, 1318].forEach(function(f, i) { tone(f, f, 0.28, 'triangle', 0.22 * v, i * 0.13); });
        },
        result2: function(v) {
            [523, 659, 784].forEach(function(f, i) { tone(f, f, 0.24, 'triangle', 0.20 * v, i * 0.13); });
        },
        result3: function(v) {
            [523, 659].forEach(function(f, i) { tone(f, f, 0.24, 'triangle', 0.20 * v, i * 0.13); });
        },
        resultOther: function(v) { tone(440, 440, 0.20, 'triangle', 0.16 * v); tone(349, 349, 0.30, 'triangle', 0.16 * v, 0.16); },

        // その他
        chat: function(v) { tone(1175, 1175, 0.07, 'sine', 0.08 * v); },
        mapChange: function(v) { tone(392, 784, 0.30, 'sine', 0.16 * v); noise(0.30, 600, 1800, 0.06 * v, 0, 'bandpass'); }
    };

    // 連続音の間引き（ミリ秒）。ここに無い音は間引かない
    var THROTTLE_MS = {
        jump: 80, land: 150, coin: 70, paint: 110, score: 220, chat: 400, itemGet: 100
    };
    var lastPlayedAt = {};

    function play(name, opts) {
        try {
            if (!enabled) return;
            var recipe = RECIPES[name];
            if (!recipe) return;
            var now = Date.now();
            var throttle = THROTTLE_MS[name] || 0;
            if (throttle && lastPlayedAt[name] && now - lastPlayedAt[name] < throttle) return;
            lastPlayedAt[name] = now;

            if (!ensureContext()) return;
            if (ctx.state === 'suspended') {
                // ユーザー操作外では再開できないことがある。失敗しても黙る
                try { ctx.resume(); } catch (err) {}
                if (ctx.state !== 'running') return;
            }
            var gain = (opts && isFinite(opts.gain)) ? Math.min(1.5, Math.max(0, opts.gain)) : 1;
            if (gain <= 0) return;
            recipe(gain);
        } catch (err) {
            // 音の失敗でゲームを止めない
        }
    }

    function saveSettings() {
        try {
            localStorage.setItem(LS_ENABLED, enabled ? '1' : '0');
            localStorage.setItem(LS_VOLUME, String(volume));
        } catch (err) {}
    }

    // ---- 設定UI（左上・マップ変更ボタンの下）----
    var uiBuilt = false;
    function initSoundUI() {
        if (uiBuilt) return;
        var uiLayer = document.getElementById('ui-layer');
        if (!uiLayer) return; // UI生成前。loader から再度呼ばれる
        uiBuilt = true;

        var topExclusionHeight = window.innerHeight >= 812 ? 98 : 74;

        var btn = document.createElement('div');
        btn.id = 'sfx-btn';
        btn.style.cssText = 'position:absolute; left:10px; top:' + (topExclusionHeight + 65) + 'px;' +
            'width:40px; height:40px; background:rgba(40,40,60,0.85); border:2px solid rgba(100,200,255,0.9);' +
            'border-radius:8px; color:#fff; font-size:18px; display:flex; justify-content:center; align-items:center;' +
            'cursor:pointer; z-index:100; pointer-events:auto; -webkit-tap-highlight-color:transparent;';
        btn.textContent = enabled ? '🔊' : '🔇';

        var panel = document.createElement('div');
        panel.id = 'sfx-panel';
        panel.style.cssText = 'position:absolute; left:10px; top:' + (topExclusionHeight + 112) + 'px;' +
            'background:rgba(15,15,25,0.95); border:2px solid #64c8ff; border-radius:10px; padding:12px 14px;' +
            'color:#fff; font-family:sans-serif; font-size:14px; z-index:1001; display:none; pointer-events:auto;' +
            'min-width:190px; box-shadow:0 8px 24px rgba(0,0,0,0.6);';
        panel.innerHTML =
            '<div style="font-weight:bold; margin-bottom:10px;">効果音</div>' +
            '<label style="display:flex; align-items:center; gap:8px; margin-bottom:10px;">' +
            '<input type="checkbox" id="sfx-enabled" style="width:20px; height:20px;"> ON / OFF</label>' +
            '<div style="margin-bottom:4px;">音量</div>' +
            '<input type="range" id="sfx-volume" min="0" max="100" step="1" style="width:100%;">';

        uiLayer.appendChild(btn);
        uiLayer.appendChild(panel);

        var enabledBox = panel.querySelector('#sfx-enabled');
        var volumeSlider = panel.querySelector('#sfx-volume');
        enabledBox.checked = enabled;
        volumeSlider.value = String(Math.round(volume * 100));

        var stop = function(e) { e.stopPropagation(); };
        ['touchstart', 'pointerdown', 'mousedown'].forEach(function(ev) {
            btn.addEventListener(ev, stop, { passive: true });
            panel.addEventListener(ev, stop, { passive: true });
        });

        btn.addEventListener('click', function(e) {
            e.stopPropagation();
            panel.style.display = (panel.style.display === 'none') ? 'block' : 'none';
            unlock();
        });
        enabledBox.addEventListener('change', function() {
            enabled = !!enabledBox.checked;
            btn.textContent = enabled ? '🔊' : '🔇';
            saveSettings();
            if (enabled) { unlock(); play('vote'); }
        });
        volumeSlider.addEventListener('input', function() {
            volume = Math.min(1, Math.max(0, parseInt(volumeSlider.value, 10) / 100 || 0));
            if (master) master.gain.value = volume;
            saveSettings();
        });
        volumeSlider.addEventListener('change', function() {
            if (enabled) { unlock(); play('vote'); }
        });
    }

    window.SFX = {
        play: play,
        unlock: unlock,
        isEnabled: function() { return enabled; },
        setEnabled: function(v) { enabled = !!v; saveSettings(); },
        getVolume: function() { return volume; },
        setVolume: function(v) {
            volume = Math.min(1, Math.max(0, v));
            if (master) master.gain.value = volume;
            saveSettings();
        },
        initUI: initSoundUI
    };
    window.initSoundUI = initSoundUI;
})();
