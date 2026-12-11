// Firebase 主控台 →「專案設定」→「您的應用程式」→ 網頁應用程式 的 firebaseConfig。
// 這些值會公開在網頁裡，這是正常的：真正的保護是 firestore.rules。
// apiKey 留空時，網站自動使用「本機示範模式」（localStorage，只能同一台電腦多分頁測試）。
export const firebaseConfig = {
  apiKey: 'AIzaSyBad4XcZbjtMFPbU47JkfvPfSEHaze3UXA',
  authDomain: 'plm-portal.firebaseapp.com',
  projectId: 'plm-portal',
  storageBucket: 'plm-portal.firebasestorage.app',
  messagingSenderId: '1069981422689',
  appId: '1:1069981422689:web:6890e71111dd45e1d50620',
};
