# 都市計畫使用分區查詢服務 — 部署說明

這是「查詢都市計畫分區」功能背後的小型自動化服務，需要部署到 Render.com(免費方案)才能讓冒泡神器的查詢功能運作。以下是完整的部署步驟，即使沒有寫程式經驗也可以跟著做。

## 這個服務是做什麼的？

它會自動幫你在「全國土地使用分區資料查詢系統」網站上，依照你原本手動操作的步驟(選縣市→輸入門牌→定位→點擊查詢)去查詢，然後把結果(使用分區、計畫案名稱、參考面積、地圖截圖)傳回給冒泡神器使用。

## 部署前你需要準備

1. 一個 GitHub 帳號(免費)：https://github.com/signup
2. 一個 Render 帳號(免費，可以直接用 GitHub 帳號登入)：https://render.com

## 步驟一：把這個資料夾上傳到 GitHub

1. 登入 GitHub 後，點右上角「+」→「New repository」。
2. Repository name 填 `zoning-lookup-service`(或你喜歡的名稱)，設為 Private 或 Public 都可以，然後按「Create repository」。
3. 建立完成後，畫面上會有「uploading an existing file」的連結，點進去。
4. 把這個資料夾裡的所有檔案(`server.js`、`package.json`、`Dockerfile`、`.gitignore`)拖曳上傳，然後按下方的「Commit changes」。

## 步驟二：在 Render 建立服務

1. 登入 Render 後，點「New +」→「Web Service」。
2. 選擇「Build and deploy from a Git repository」，授權並選擇你剛剛建立的 `zoning-lookup-service` 這個 repository。
3. 設定畫面中：
   - **Name**：自己取一個名字即可，例如 `zoning-lookup-service`
   - **Region**：選 Singapore(離台灣最近)
   - **Instance Type / Plan**：選 **Free**
   - **Runtime**：Render 會自動偵測到有 `Dockerfile`，選 **Docker** 即可
4. 往下捲動找到「Environment Variables」，新增一筆：
   - Key：`SHARED_SECRET`
   - Value：`bp9dg-Trzut6I5HS4wJOqPg5iHCcnxm0`

   （這組密碼是用來確認只有冒泡神器可以呼叫這個查詢服務，避免被其他人濫用，請直接複製貼上這組值，不用自己更改。）
5. 按下「Create Web Service」，Render 會開始建置，第一次建置大約需要 3-5 分鐘，請耐心等待。
6. 建置完成、狀態顯示綠色「Live」之後，畫面最上方會有一個網址，長得像：
   `https://zoning-lookup-service-xxxx.onrender.com`

   **請把這個網址複製下來，貼回對話中告訴我**，我會用它完成後續設定，讓「查詢都市計畫分區」功能真正上線。

## 重要提醒

- 免費方案在 15 分鐘沒有人使用後會自動休眠，下次查詢時需要額外等待約 30-50 秒喚醒服務，之後查詢就會恢復正常速度，這是免費方案的正常現象。
- 這個服務只會依照你原本驗證過的正確流程去查詢，如果查詢過於頻繁導致對方網站出現人機驗證畫面，服務會直接回報「請稍後再試」，不會嘗試自動通過驗證。
- 之後如果對方網站改版導致查詢失敗，把 Render 上的錯誤訊息(Logs 頁籤)告訴我，我可以協助排查。

## 之後要怎麼更新程式？

如果之後我幫你修改了 `server.js` 等檔案，只要把新檔案重新上傳覆蓋到 GitHub 的 repository(GitHub 網頁上可以直接點檔案→鉛筆圖示編輯，或刪除舊檔重新上傳)，Render 會自動偵測到更新並重新部署，不需要重新設定一次。
