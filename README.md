# PLM Portal

外觀是 PLM 系統的「誰是臥底」網頁遊戲。系統名稱與公司都是虛構的。

| 遊戲 | 畫面上 |
|---|---|
| 房號 | 專案料號 `PRJ-XXXX` |
| 你的詞 | 指派零件描述（預設遮蔽，按住「檢視」才顯示，Esc 立刻遮回） |
| 每一輪 | 工程變更單 ECN-001、ECN-002… |
| 投票 | 簽核時「駁回」某位成員 |
| 出局 | 成員帳號「已停用」 |
| 結束 | 結案報告：標準件（平民詞）、異常件（臥底詞）、異常件負責人（臥底） |

## 怎麼玩

1. 主持人輸入名字，按「建立新專案」，把料號告訴大家。
2. 其他人輸入名字和料號，按「開啟」。至少 3 人。
3. 主持人選異常件（臥底）數量，按「發布 ECN-001」。每個人按住「檢視」看自己的詞。
4. 輪流口頭描述自己的詞，但不能直接說出來。
5. 主持人按「送出簽核」，每個人在成員列表駁回一個人；全部簽核後自動結算。
6. 臥底全部出局，平民勝；臥底人數大於等於平民，臥底勝。平票則無人出局，進下一輪。

主持人的瀏覽器負責發詞與計票，所以**主持人看得到所有人的詞**（靠誠信）；其他人只看得到自己的。

## 模式

- **本機示範模式**：`src/firebase-config.js` 的 `apiKey` 留空時使用。資料存在瀏覽器 localStorage，只能在同一台電腦開多個分頁測試。
- **Firebase 模式**：填好 `firebaseConfig` 後自動切換，大家用各自的手機或電腦即時連線。

## 設定 Firebase

1. 到 [Firebase 主控台](https://console.firebase.google.com/) 建立專案（不需要 Google Analytics）。
2. 「Authentication」→ 開始使用 →「登入方式」→ 啟用 **匿名**。
3. 「Firestore Database」→ 建立資料庫（正式版模式，區域選 `asia-east1`）。
4. Firestore「規則」分頁：把 `firestore.rules` 整份貼上，按「發布」。
5. 「專案設定」→「您的應用程式」→ 新增**網頁**應用程式，把 `firebaseConfig` 的值填進 `src/firebase-config.js`。
6. 「Authentication」→「設定」→「授權網域」：加入 `0zhen.github.io`。

`firebaseConfig` 本來就會公開在網頁裡，安全性靠 `firestore.rules`。

## 本機開發

純靜態網頁，沒有建置步驟：

```bash
python3 -m http.server 8000
```

打開 http://localhost:8000/
