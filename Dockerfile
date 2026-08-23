# 用 Playwright 官方的 base image，裡面已經裝好 Chromium 以及所有需要的系統套件，
# 不用在 Render 的免費方案上另外安裝，比較不容易失敗。
FROM mcr.microsoft.com/playwright:v1.47.0-jammy

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "server.js"]
