// =====================================
// map_list.js
// マップのリストと情報を管理する
// ★各マップの初期リスポーン地点（列, 行）の定義を追加
// =====================================

window.MapList = [
    {
        id: "default",
        title: "デフォルトマップ",
        script: "maps/map_default.js",
        description: "最も基本的な地形のマップです。少人数のミニゲームで遊びやすいスタンダードな構成になっています。",
        spawnGrid: { col: 12, row: 14 } // 12列目、14行目を初期位置にする
    },
    {
        id: "parking",
        title: "立体駐車場",
        script: "maps/map_parking.js",
        description: "立体駐車場をモチーフにしたマップです。3階建てです。中人数〜大人数で遊ぶのに良いかもしれません。かくれんぼとかしても楽しいかも。",
        spawnGrid: { col: 14, row: 23 } // 駐車場のスタート地点になりそうな場所

    },
    {
        id: "cross",
        title: "十字マップ",
        script: "maps/map_cross.js",
        description: "見晴らしのいい狭い十字架マップです。壁も少ないので、落ちないように気を付けてね。",
        spawnGrid: { col: 12, row: 12 } // 十字のスタート地点になりそうな場所
    },
    {
        id: "castle",
        title: "お城",
        script: "maps/map_castle.js",
        description: "地下室から屋上まで4層のお城です。部屋と隠れる場所がたくさんあります。かくれんぼや大人数のミニゲームに。",
        spawnGrid: { col: 25, row: 14 } // 1F玄関ホール
    },
    {
        id: "athletic",
        title: "アスレチック",
        script: "maps/map_athletic.js",
        description: "細長く伸びるアスレチックコースです。飛び石・細い橋・塔を登ってゴールの展望台を目指そう。落下注意！",
        spawnGrid: { col: 46, row: 6 } // スタート広場
    }

];


