# 歪計劃 AI 工作室

把遊戲交給一組 AI 團隊：成員先各自提案、討論律定分工，再同時開工，每項任務由另一位交叉審查（不過就退回修正）。網頁即時顯示分工、進度、討論與遊戲預覽。

**每開一個專案，就會建立一組自己的成員**（例如 Claude Code、Codex、NVIDIA 各一位），多個專案可以同時進行、互不干擾。

## 重點功能
- **一句指令開工**：上方指令框輸入要做的事，三個 AI 同時思考、說明各自專長並提案，主持人依專長分工。
- **輪次排程**：分工時排好「第 1、2、3… 輪」，每輪做完休息（預設 5 小時，配合 Claude / Codex 額度週期），時間到自動開始下一輪。
- **額度用完自動分擔**：偵測到 usage limit / rate limit，就把那位還沒做的工作分給其他人；額度恢復後他回到團隊、拿回還沒人動的工作，並先收到離開期間的進度簡報。
- **指定資料夾＋完全自主**：可以讓 AI 直接在你指定的資料夾工作；完全自主模式下 Claude（bypassPermissions）、Codex（不設沙盒）、API 成員（可執行指令）都不會停下來詢問。
- **即時進度**：三個 AI 並排顯示正在讀寫哪個檔、跑什麼指令。

## 可用的 AI 成員
| 成員 | 類型 | 怎麼接 |
|---|---|---|
| Claude Code | 本機 CLI（自己讀寫檔、跑指令） | `npm i -g @anthropic-ai/claude-code`，用 Claude Pro/Max 帳號登入 |
| Codex | 本機 CLI（自己讀寫檔、跑指令） | `npm i -g @openai/codex`，用 ChatGPT 帳號登入 |
| NVIDIA | API（工作室代為讀寫檔；完全自主模式可跑指令） | 到 https://build.nvidia.com/settings/api-keys 免費產生 `nvapi-` 金鑰 |
| 其他 | API | 設定 →「＋ 新增 AI」：任何 OpenAI 相容服務（OpenRouter、Groq、DeepSeek、本機 Ollama…） |

API 型成員的運作方式：工作室把專案檔案內容附在提示裡，模型用 `<<<FILE>>>`（整檔）或 `<<<EDIT>>>`（搜尋取代）格式回覆，工作室替它寫入，寫入失敗會回報給模型重試。實際寫入了哪些檔案以工作室紀錄為準，修改沒套用成功時會在回報裡標 ⚠️，讓審查人看得到。

## 需求
- 主機安裝 Node.js 18 以上

## 啟動
Windows：雙擊 `啟動工作室.bat`
其他：`node server.js` → 開 http://localhost:5180
手機/其他電腦：同網路下開 `http://主機IP:5180`

## 存取密碼
從主機本身開 `http://localhost:5180` 不需要密碼；其他裝置（區網、手機、Cloudflare 網址）都要登入。
1. 把 `.env.example` 複製成 `.env`，填入 `STUDIO_PASSWORD=你的密碼`（`.env` 已列在 `.gitignore`，不會上傳）。
2. 或不用 `.env`，在主機上開工作室 → ⚙ 設定 → 存取密碼。
登入一次保留 30 天；同一個來源 10 分鐘內錯 8 次會被暫時擋下。

## 對外網址（Cloudflare Tunnel → aigamingstudio.yzprojecttw.com）
工作室要在主機上呼叫 Claude Code / Codex，所以不能放在 Cloudflare Pages/Workers；改用 Cloudflare Tunnel 把網址接到主機上的工作室，不用開防火牆或固定 IP。
1. 確認 `yzprojecttw.com` 已經在 Cloudflare 上。
2. Cloudflare 控制台 → Networking（或 Zero Trust → Networks）→ Tunnels → 建立 Tunnel（Cloudflared），名稱例如 `aigamingstudio`。
3. 複製頁面給的權杖（`eyJ...` 開頭那一長串），貼到 `.env` 的 `CLOUDFLARE_TUNNEL_TOKEN=`。
4. 在 Tunnel 新增 Published application / Public hostname：子網域 `aigamingstudio`、網域 `yzprojecttw.com`、服務 `HTTP` → `localhost:5180`。
5. 主機安裝 cloudflared：`winget install --id Cloudflare.cloudflared`
6. 先開 `啟動工作室.bat`，再開 `啟動對外網址.bat`，兩個視窗都開著時就能從 https://aigamingstudio.yzprojecttw.com 使用。
   想開機自動連線：用系統管理員身分執行 `cloudflared.exe service install <權杖>`，之後就不用開 `啟動對外網址.bat`。
7. 建議再加一層：Cloudflare Zero Trust → Access → Applications 幫這個網址加 Email 驗證碼登入，只允許你自己的信箱。

## 使用
1. 左側成員卡：Claude Code / Codex 按「登入」；NVIDIA 按「設定金鑰」貼上金鑰、按「載入清單」選模型。
2. 按「測試連線」，看到「已登入」或「連線正常」即可。
3. 右上「＋ 新專案」→ 填遊戲名稱與需求、勾選成員、選主持人 → 開始。
4. 上方的專案列可以切換專案；每個專案各自有暫停／停止／繼續。
5. 流程：提案 → 律定分工（主持人整合並指定審查人、其他成員確認，可來回兩輪）→ 執行與互審 → 完成。

## 介面
- **專案列**：所有專案與進度，藍點表示正在工作。
- **團隊**：本專案成員的狀態（思考／實作／審查）、目前在做什麼、負責完成數、審查數、即時輸出。
- **看板**：待辦／進行中／審查中／退回修改／完成。點卡片看歷程，可改派負責人、審查人或要求重做。
- **分工表**：所有任務的負責人、審查人、狀態、退回次數、用時。
- **遊戲預覽／檔案**：直接試玩成果、看他們寫的檔案。
- **討論紀錄**：提案、分工討論、回報、審查意見。底部可用老闆身份下指示，會帶進他們下一步的提示。

## 設定（⚙）
- 模式：正式／模擬（模擬不耗額度，用來看流程）
- AI 成員：啟用/停用、CLI 指令路徑（只能在主機上改）、API 成員的網址/金鑰/模型、新增或移除自訂 AI
- 審查退回上限（預設 2 次，超過就帶問題結案）、單步逾時、API 最大輸出 token

## 檔案
- 專案成果：`workspace/<專案ID>/`（入口 `index.html`）
- 狀態與金鑰：`data/state.json`（重開後可按「繼續」接著做）。金鑰只存在主機上，不會傳到瀏覽器。
- `.env`：存取密碼與 Tunnel 權杖。`data/`、`.env`、`workspace/` 都不會上傳到 GitHub。

⚠️ 完全自主模式（預設）下，AI 能在專案資料夾內自由讀寫、裝套件、執行任何指令（Claude 用 bypassPermissions、Codex 用 --dangerously-bypass-approvals-and-sandbox）。指定既有資料夾前請先用 git 或複製備份；需要限制時到 ⚙ 改成安全模式。同時跑多個專案時，每個專案都會各自呼叫 AI，訂閱額度消耗會跟著倍增。密碼請用夠長、別人猜不到的組合；對外開放時建議加上 Cloudflare Access。
