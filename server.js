// 都市計畫使用分區查詢微服務
//
// 這支服務只做一件事：模擬真人在「全國土地使用分區資料查詢系統」
// (https://luz.nlma.gov.tw) 網站上，依照下列已驗證過、100%正確的操作流程，
// 查出指定地址的「使用分區」資料：
//
//   系統功能 → 全國門牌地址 → 選擇縣市及輸入門牌 → 定位門牌地址(MAP) → 點擊查詢該定位點
//
// 之所以需要一支獨立的瀏覽器自動化服務(而不是直接在 Supabase Edge Function 裡打 API)，
// 是因為該網站在「點擊地圖查詢」這一步，會即時產生一組只能用一次、且必須來自
// 真實瀏覽器互動的驗證碼(GTOKEN)，單純用程式發送網路請求是拿不到有效驗證碼的。
// Supabase Edge Function(Deno Deploy)又無法執行瀏覽器，所以才用這支跑在
// Render.com 上、內建瀏覽器的小服務來處理這一步。

const express = require('express');
const { chromium } = require('playwright');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SHARED_SECRET = process.env.SHARED_SECRET || '';
const TARGET_URL = 'https://luz.nlma.gov.tw/web/default.aspx';

// 遇到人機驗證(Cloudflare)畫面時會出現的文字，用來判斷是否被擋下。
// 一旦偵測到，一律直接回報錯誤，絕不嘗試繞過或自動完成驗證。
const CAPTCHA_MARKERS = ['驗證您是人類', '正在進行驗證程序', 'Just a moment', 'Checking your browser'];

function looksLikeCaptcha(text) {
  return CAPTCHA_MARKERS.some((m) => text.includes(m));
}

// 使用者輸入可能用「台」，但網站下拉選單一律用「臺」，這裡先正規化避免選不到選項。
function normalizeCounty(s) {
  return s.replace(/台/g, '臺');
}

// 把完整地址切成「縣市」「鄉鎮市區」「其餘門牌」三段，
// 因為網站是用兩個下拉選單(縣市、鄉鎮市區) + 一個門牌輸入框，分開輸入的。
function parseAddress(fullAddress) {
  const s = normalizeCounty(fullAddress.trim());
  const countyMatch = s.match(/^(.{2,3}[市縣])/);
  if (!countyMatch) return null;
  const county = countyMatch[1];
  const rest1 = s.slice(county.length);
  const districtMatch = rest1.match(/^(.{1,3}[區鄉鎮市])/);
  if (!districtMatch) return null;
  const district = districtMatch[1];
  const address = rest1.slice(district.length);
  if (!address) return null;
  return { county, district, address };
}

// 瀏覽器只啟動一次、常駐重複使用(每次查詢只開新的分頁 context，用完即關)，
// 這樣可以大幅縮短「非冷啟動」情況下的查詢時間。
let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
  }
  return browserPromise;
}

// 簡單佇列：同一時間只處理一筆查詢，不同時開多個分頁查詢，
// 避免查詢過於密集而觸發網站本身的流量防護(Cloudflare 人機驗證)。
let queue = Promise.resolve();
function enqueue(task) {
  const result = queue.then(task, task);
  queue = result.then(
    () => {},
    () => {}
  );
  return result;
}

async function lookupZoning(fullAddress) {
  const parsed = parseAddress(fullAddress);
  if (!parsed) {
    return {
      ok: false,
      error: 'address_parse_failed',
      message: '無法從地址判斷縣市/鄉鎮市區，請確認地址格式(例:臺中市西屯區西屯路二段297號)',
    };
  }
  const { county, district, address } = parsed;

  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1440 } });
  const page = await context.newPage();

  // 收集瀏覽器端的 console 錯誤/例外，萬一「地圖定位失敗」再發生，
  // 可以從回傳訊息看出網站那邊的 JS 是否真的丟出例外，而不是只能猜測是不是等太短。
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(msg.text());
  });

  try {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 網站預設把左側「系統功能」查詢面板收合起來(寬度0，選單/輸入框都在畫面上但不可見)，
    // 一定要先呼叫頁面自己的 loadmenu() 把面板展開，後面的下拉選單/輸入框才能真正操作、
    // 且驗證後發現面板收合時最後「點地圖查詢」那步也不會正確觸發，所以這步不能省略。
    await page.evaluate(() => {
      if (typeof window.loadmenu === 'function') window.loadmenu();
    });
    await page.waitForTimeout(500);

    await page.waitForSelector('#COUNTY_0101', { timeout: 20000 });

    let bodyText = await page.innerText('body');
    if (looksLikeCaptcha(bodyText)) {
      return { ok: false, error: 'captcha', message: '查詢系統目前需要人機驗證，請稍後再試' };
    }

    // 選擇縣市／鄉鎮市區／填入地址。
    // 這裡刻意不用 page.selectOption()/page.fill()：即使已經呼叫過 loadmenu() 展開面板，
    // 這幾個欄位在 Playwright 的可視性判定下仍常常被視為「不可視」(element is not visible)，
    // 導致 fill()/selectOption() 的可視性檢查一直重試到逾時失敗。
    // 改用 page.evaluate() 直接操作 DOM(設定 value + 觸發 change/input 事件)，
    // 這正是先前互動測試已驗證可行、能繞開可視性檢查的做法，同時也省去可視性輪詢、速度快很多。
    const countySet = await page.evaluate((label) => {
      const sel = document.querySelector('#COUNTY_0101');
      if (!sel) return 'no_element';
      const opt = Array.from(sel.options).find((o) => o.text === label);
      if (!opt) return 'no_option';
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    }, county);
    if (countySet !== 'ok') {
      return { ok: false, error: 'county_not_found', message: `查無縣市選項:${county}` };
    }
    await page.waitForTimeout(600);

    // 鄉鎮市區選單是縣市選定後才動態產生的，用短輪詢等待選項真的出現後再設定
    let townSet = 'no_option';
    for (let i = 0; i < 20 && townSet !== 'ok'; i++) {
      townSet = await page.evaluate((label) => {
        const sel = document.querySelector('#TOWN_0101');
        if (!sel) return 'no_element';
        const opt = Array.from(sel.options).find((o) => o.text === label);
        if (!opt) return 'no_option';
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return 'ok';
      }, district);
      if (townSet !== 'ok') await page.waitForTimeout(300);
    }
    if (townSet !== 'ok') {
      return { ok: false, error: 'district_not_found', message: `查無鄉鎮市區選項:${district}` };
    }
    await page.waitForTimeout(400);

    // 填入門牌地址(不含縣市/鄉鎮市區)並觸發查詢
    await page.evaluate((addr) => {
      const input = document.querySelector('#AddressName0_0101');
      if (input) {
        input.value = addr;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }, address);
    await page.evaluate(() => window.GetaAddressList('0101'));

    // Render 免費方案的 CPU 很有限，AJAX 查詢的實際耗時比本機測試慢很多，
    // 用固定 1500ms 常常等不到結果就去找「MAP」圖示，改用輪詢等待結果真的出現(最多10秒)。
    let zoomLinkCount = 0;
    for (let i = 0; i < 20 && zoomLinkCount === 0; i++) {
      zoomLinkCount = await page.evaluate(
        () => document.querySelectorAll('a[onclick*="ZoomToAddress"]').length
      );
      if (zoomLinkCount === 0) await page.waitForTimeout(500);
    }

    bodyText = await page.innerText('body');
    if (looksLikeCaptcha(bodyText)) {
      return { ok: false, error: 'captcha', message: '查詢系統目前需要人機驗證，請稍後再試' };
    }

    // 找到查詢結果列上的「MAP」定位圖示。
    // 這裡刻意用 onclick 內含 ZoomToAddress 的 <a> 元素當選擇器(而不是文字或像素座標)，
    // 因為這個圖示本身沒有文字內容，且畫面座標會因裝置而不同，唯有這個屬性穩定可靠。
    if (zoomLinkCount === 0) {
      return { ok: false, error: 'address_not_found', message: '查無此門牌地址，請確認地址是否正確' };
    }
    // 確保「查詢」工具處於啟用狀態(預設就是啟用，這裡保險再點一次確保沒被切換掉)
    await page.evaluate(() => {
      if (window.w2ui && window.w2ui.layout_main_toolbar) {
        window.w2ui.layout_main_toolbar.click('itemrdo3');
      }
    });

    // 直接呼叫該元素的 onclick 處理函式(而不是 Playwright 的 .click())，
    // 因為這個定位圖示在畫面上的實際可視狀態不穩定，用 onclick() 可以不受影響地觸發同樣的效果
    // (它只是把地圖置中+插一根圖釘，不需要真實滑鼠事件)。
    // 實測發現在Render較慢的環境下，第一次呼叫偶爾會因為地圖底層(ArcGIS)物件還沒初始化完成
    // 而丟出例外(例如 Cannot read properties of undefined (reading '_getInfo'))，
    // 導致這次呼叫直接中斷、圖釘沒被加進去。所以這裡用 try/catch 包住並重試，
    // 每次重試都重新查詢一次「MAP」連結(避免拿到過期的DOM參照)，多給地圖初始化的時間。
    let gfxCount = 0;
    let lastClickError = null;
    for (let attempt = 1; attempt <= 6 && gfxCount === 0; attempt++) {
      const clickResult = await page.evaluate(() => {
        const el = document.querySelector('a[onclick*="ZoomToAddress"]');
        if (!el || typeof el.onclick !== 'function') return { clicked: false, error: 'no_element' };
        try {
          el.onclick();
          return { clicked: true, error: null };
        } catch (e) {
          return { clicked: false, error: String((e && e.message) || e) };
        }
      });
      lastClickError = clickResult.error;
      gfxCount = await page.evaluate(() => {
        const gfx = window.map && window.map.graphics && window.map.graphics.graphics;
        return gfx ? gfx.length : 0;
      });
      if (gfxCount === 0) await page.waitForTimeout(800);
    }

    // 算出剛剛定位的地圖圖釘(pin)實際顯示在畫面上的像素座標
    const screenPos = await page.evaluate(() => {
      const gfx = window.map && window.map.graphics && window.map.graphics.graphics;
      if (!gfx || !gfx.length) return null;
      const pt = gfx[gfx.length - 1].geometry;
      const sp = window.map.toScreen(pt);
      const rect = window.map.container.getBoundingClientRect();
      return { x: rect.left + sp.x, y: rect.top + sp.y };
    });
    if (!screenPos) {
      return {
        ok: false,
        error: 'map_pin_not_found',
        message: '地圖定位失敗，請稍後再試',
        debugLastClickError: lastClickError,
        debugPageErrors: pageErrors.slice(-5),
      };
    }

    // 關鍵一步：用「真實滑鼠事件」點擊地圖上的圖釘位置，網站才會核發查詢用的一次性驗證碼(GTOKEN)。
    // 一定要用 page.mouse.click(真實滑鼠事件)，不能用 JS 模擬點擊(element.click()/dispatchEvent)。
    // 實測發現點擊後查詢有時不會立刻觸發(原因不明，可能跟畫面剛切換/重繪的時序有關)，
    // 所以這裡設計成最多重試 3 次，每次都重新掛監聽再點擊，大幅提高成功率。
    let identifyResp = null;
    for (let attempt = 1; attempt <= 3 && !identifyResp; attempt++) {
      const identifyRespPromise = page
        .waitForResponse(
          (r) => r.url().includes('ws_identify.ashx') && r.request().method() === 'POST',
          { timeout: 8000 }
        )
        .catch(() => null);
      await page.mouse.click(screenPos.x, screenPos.y);
      identifyResp = await identifyRespPromise;
    }

    bodyText = await page.innerText('body');
    if (looksLikeCaptcha(bodyText)) {
      return { ok: false, error: 'captcha', message: '查詢系統目前需要人機驗證，請稍後再試' };
    }

    if (!identifyResp) {
      return { ok: false, error: 'identify_timeout', message: '查詢逾時，請稍後再試' };
    }

    let identifyJson;
    try {
      identifyJson = await identifyResp.json();
    } catch (e) {
      return { ok: false, error: 'identify_parse_failed', message: '查詢結果解析失敗' };
    }

    if (identifyJson && identifyJson.success === 'false') {
      return { ok: false, error: 'identify_verification_failed', message: '定位驗證失敗，請稍後再試一次' };
    }

    const layer5 = identifyJson && identifyJson['5'];
    const features = (layer5 && layer5.features) || [];
    if (!features.length) {
      return {
        ok: true,
        found: false,
        county,
        district,
        address,
        message: '此位置查無都市計畫使用分區資料(可能為非都市土地或資料不足)',
      };
    }

    const attrs = features[0].attributes || {};

    // 擷取地圖區域截圖，作為查詢結果的參考圖
    let mapImageBase64 = null;
    try {
      const mapHandle = await page.$('#mapDiv');
      const buf = await (mapHandle || page).screenshot({ type: 'jpeg', quality: 70 });
      mapImageBase64 = buf.toString('base64');
    } catch (e) {
      // 截圖失敗不影響主要查詢結果，忽略即可
    }

    return {
      ok: true,
      found: true,
      county,
      district,
      address,
      planAreaName: attrs['計畫區名稱'] || null,
      planName: attrs['計畫案名稱'] || null,
      zoneName: attrs['使用分區'] || null,
      zoneShort: attrs['分區簡稱'] || null,
      refArea: attrs['參考面積'] || null,
      note: attrs['備註'] || null,
      dataQuality: attrs['資料品質'] || null,
      mapImageBase64,
    };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/lookup', async (req, res) => {
  if (!SHARED_SECRET || req.headers['x-shared-secret'] !== SHARED_SECRET) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  const fullAddress = req.body && req.body.address;
  if (!fullAddress || typeof fullAddress !== 'string') {
    return res.status(400).json({ ok: false, error: 'missing_address', message: '缺少 address 參數' });
  }

  try {
    const result = await enqueue(() => lookupZoning(fullAddress));
    res.json(result);
  } catch (e) {
    console.error('lookup error:', e);
    res.status(500).json({ ok: false, error: 'internal_error', message: String((e && e.message) || e) });
  }
});

app.listen(PORT, () => {
  console.log(`zoning-lookup-service listening on port ${PORT}`);
});
