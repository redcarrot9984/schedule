(function (global) {
  "use strict";

  // GitHub Pages 公開用の基本設定
  // 外部サービス登録なしでそのまま「URL共有モード」で動作します。
  // リアルタイム自動同期を使いたい場合のみ、Firebase Realtime Database の URL を設定してください。
  global.APP_CONFIG = {
    title: "日程調整",
    firebaseDatabaseUrl: ""
  };
})(typeof window !== "undefined" ? window : globalThis);
