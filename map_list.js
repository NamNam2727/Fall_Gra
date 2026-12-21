// =====================================
// map_list.js
// マップのリストと情報を管理する
// 各マップはボクセル形式 {size:[W,H,D], blocks:[[x,y,z,"full"|"slope",dir?],...]}
// （x,zはマス単位、yは半ブロック単位。convert_voxel.py で生成）
// spawnGrid は初期リスポーン地点で、row=x添字、col=z添字
// =====================================

window.MapList = [
    {
        id: "default",
        title: "デフォルトマップ",
        script: "maps/map_default.js",
        description: "最も基本的な地形のマップです。少人数のミニゲームで遊びやすいスタンダードな構成になっています。",
        spawnGrid: { col: 12, row: 14 } // x=14, z=12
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
        description: "広い外堀と城壁に囲まれたお城です。橋を渡って正面入り口から入ると、左右の坂道で2階の王室や地下へ、トンネルの先から城壁の屋上通路へ上がれます。裏側の外堀には地下への秘密の入り口も。かくれんぼや大人数のミニゲームに。",
        spawnGrid: { col: 26, row: 50 }, // 東の陸地、橋の外側
        spawnAngle: Math.PI / 2 // カメラ角度。西の正面入り口を向いて開始
    },
    {
        id: "athletic",
        title: "アスレチック",
        script: "maps/map_athletic.js",
        description: "細長く伸びるアスレチックコースです。飛び石・細い橋・塔を登ってゴールの展望台を目指そう。落下注意！",
        spawnGrid: { col: 46, row: 6 } // スタート広場
    }

];


