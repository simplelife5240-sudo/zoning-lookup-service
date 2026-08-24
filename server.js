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

// 全形數字轉半形，因為158網站回傳的門牌資料(HOUSE_NO等)一律用全形數字(例如"２９７")，
// 但使用者輸入地址時打的是半形數字，比對前都要先正規化成同一種寬度。
function toHalfWidthDigits(s) {
  return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

// 把地址拆成「鄉鎮市區」「路段」「巷弄」「門牌號」四段，專門給158(臺中市自己的GIS系統)用。
// 158目前只服務臺中市，所以縣市固定要求是「臺中市」，不是的話直接回錯誤。
function parseAddress158(fullAddress) {
  const s = normalizeCounty(fullAddress.trim());
  if (!s.startsWith('臺中市')) return null;
  const rest0 = s.slice('臺中市'.length);
  const districtMatch = rest0.match(/^(.{1,3}[區鄉鎮市])/);
  if (!districtMatch) return null;
  const district = districtMatch[1];
  const rest1 = rest0.slice(district.length);
  const roadMatch = rest1.match(/^(.+?(?:路|街|道))([一二三四五六七八九十]*段)?/);
  if (!roadMatch) return null;
  const road = roadMatch[1] + (roadMatch[2] || '');
  const rest2 = rest1.slice(roadMatch[0].length);
  const laneMatch = rest2.match(/^(\d+(?:之\d+)?巷(?:\d+(?:之\d+)?弄)?)/);
  const lane = laneMatch ? laneMatch[1] : '';
  const rest3 = laneMatch ? rest2.slice(laneMatch[0].length) : rest2;
  const houseMatch = rest3.match(/^(\d+(?:之\d+)?)號/);
  if (!houseMatch) return null;
  const houseNo = houseMatch[1];
  return { district, road, lane, houseNo };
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

// 每次查詢都啟動一個全新的瀏覽器、查完就整個關掉(而不是常駐重複使用)。
// 原本為了縮短查詢時間，讓瀏覽器常駐重複使用、每次查詢只開新分頁，
// 但實測發現 Render 免費方案記憶體只有 512MB，Chromium 常駐一段時間、
// 處理過幾次查詢(尤其是地圖圖磚+ArcGIS這種較吃記憶體的網站)後會被系統直接砍掉
// (整個服務回傳 Render 自己的「502 Bad Gateway」錯誤頁，不是我們程式回的錯誤，
// 且服務會自動重啟)。改成每次查詢都用全新瀏覽器，查完立刻關閉釋放記憶體，
// 雖然每次會多花1-2秒啟動瀏覽器，但换來穩定，不會累積記憶體用量到被砍掉。
function launchBrowser() {
  return chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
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

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1024, height: 900 } });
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
    await browser.close().catch(() => {});
  }
}

// 臺中市「158空間資訊網」(lohas.taichung.gov.tw/webgis) 截圖查詢。
//
// 跟上面 luz.nlma 的查詢不同，這支不是要抓「使用分區」文字資料，而是要產生一張
// 「都市計畫分區」圖層(色塊+文字標示，例如"第二種住宅區 建蔽率60 容積率220")疊在
// 地圖上的截圖，讓使用者可以直接下載、分享到LINE。158目前只提供臺中市的資料。
//
// 整體流程：
//   1. 用158自己公開、不需要任何驗證的門牌查詢API(AddressNoLevs)，把地址轉成座標。
//      (這支API是從瀏覽器實際操作「綜合定位→戶政‧地政門牌」下拉選單時，觀察到的
//      背後真正呼叫的API，不需要透過操作下拉選單也能直接查到)
//   2. 直接呼叫158網站本身用來把地圖移動到該座標的底層函式(不是透過點選單+按「定位」
//      按鈕的方式)。原因：158網站的「定位」按鈕背後的 ADDRLocation() 函式，
//      會拿「目前下拉選單上選到的門牌文字」去比對它自己另外用AJAX抓回來的內部陣列
//      (AddrArray)以取得完整屬性資料，但我們是用程式直接操作，不是真人一步步選單，
//      這個比對常常抓不到、丟出例外，導致地圖完全不會移動(截圖會截到空白地圖)。
//      已經從網站原始碼(AddressQuery.js)分析出它背後實際上做的事，所以改成直接呼叫
//      同樣會用到的底層函式(TWDtoLonLat座標轉換、MView.goTo移動地圖)，用我們自己
//      查到的完整門牌資料組出結果，繞開那段容易出錯的比對邏輯。
//   3. 開啟「都市計畫分區」圖層(色塊+文字標示會自動疊圖，不需要額外查詢)。
//   4. 把會擋住畫面的浮動面板(操作歷程、圖層清單、圖例)隱藏起來，讓截圖乾淨好分享。
//   5. 對地圖區域截圖。
const TARGET_URL_158 = 'https://lohas.taichung.gov.tw/webgis/';

async function screenshotZoning158(fullAddress) {
  const parsed = parseAddress158(fullAddress);
  if (!parsed) {
    return {
      ok: false,
      error: 'address_parse_failed',
      message:
        '無法解析地址，158查詢目前僅支援臺中市地址，且需完整門牌(例:臺中市西屯區西屯路二段297號)',
    };
  }
  const { district, road, lane, houseNo } = parsed;

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();

  try {
    await page.goto(TARGET_URL_158, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 網站進站時可能會跳出1~2個公告/免責聲明彈窗(layui彈窗元件)，逐一按「確定」關閉，
    // 沒有彈窗就直接跳過(不是每次進站都一定會出現)。
    for (let i = 0; i < 2; i++) {
      await page.waitForTimeout(700);
      const dismissed = await page.evaluate(() => {
        const btn = document.querySelector('.layui-layer-btn0');
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      });
      if (!dismissed) break;
      await page.waitForTimeout(400);
    }

    // 呼叫158自己公開、不需要驗證的門牌查詢API，把地址轉成座標+完整屬性資料。
    // 直接在頁面內(同源)呼叫，不會有CORS問題。
    const geo = await page.evaluate(
      async ({ district, road, lane, houseNo }) => {
        const url =
          'https://lohas.taichung.gov.tw/webapicity/api/AddressNoLevs?TI=' +
          encodeURIComponent(district) +
          '&ST=' +
          encodeURIComponent(road) +
          '&MAL=' +
          encodeURIComponent(lane) +
          '&LI=';
        let data;
        try {
          const r = await fetch(url);
          if (!r.ok) return { ok: false, error: 'fetch_failed_' + r.status };
          data = await r.json();
        } catch (e) {
          return { ok: false, error: 'fetch_error' };
        }
        function toHalf(s) {
          return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
        }
        const match = Array.isArray(data) ? data.find((d) => toHalf(d.HOUSE_NO) === houseNo) : null;
        if (!match) return { ok: false, error: 'not_found' };
        return { ok: true, attrs: match };
      },
      { district, road, lane, houseNo }
    );

    if (!geo || !geo.ok) {
      return {
        ok: false,
        error: 'address_not_found',
        message: '查無此門牌地址，請確認地址是否正確(158系統目前僅支援臺中市)',
      };
    }
    const attrs = geo.attrs;

    // 直接呼叫底層函式移動地圖並插入定位圖釘，繞開網站「定位」按鈕本身的比對bug(見上方說明)。
    const locateResult = await page.evaluate((attrs) => {
      return new Promise((resolve) => {
        try {
          require(
            ['esri/geometry/Point', 'esri/geometry/SpatialReference', 'esri/layers/GraphicsLayer', 'esri/Graphic'],
            function (Point, SpatialReference, GraphicsLayer, Graphic) {
              try {
                const x97 = window.TWDtoLonLat(attrs.TWD97_E, attrs.TWD97_N, 121)[0];
                const y97 = window.TWDtoLonLat(attrs.TWD97_E, attrs.TWD97_N, 121)[1];
                const point = new Point({ x: x97, y: y97, spatialReference: new SpatialReference(4326) });
                const pointGraphic = new Graphic({
                  attributes: attrs,
                  geometry: point,
                  symbol: window.GetSimpleMarkerSymbol('red', 'cross', 12, 'red', 2, 'solid'),
                });
                const pointsLayer = new GraphicsLayer();
                pointsLayer.title = '門牌定位';
                window.TempGroupLayerADD(pointsLayer);
                window.MView
                  .goTo({ target: point, scale: 1200 }, { duration: 1200 })
                  .then(() => {
                    pointsLayer.add(pointGraphic);
                    resolve({ ok: true });
                  })
                  .catch((e) => resolve({ ok: false, error: 'goto_failed:' + String(e) }));
              } catch (e) {
                resolve({ ok: false, error: 'sync_error:' + String((e && e.message) || e) });
              }
            }
          );
        } catch (e) {
          resolve({ ok: false, error: 'require_error:' + String((e && e.message) || e) });
        }
      });
    }, attrs);

    if (!locateResult || !locateResult.ok) {
      return {
        ok: false,
        error: 'map_locate_failed',
        message: '地圖定位失敗，請稍後再試',
        debug: locateResult && locateResult.error,
      };
    }

    // 等待底圖圖磚載入(goTo本身動畫1.2秒 + 圖磚下載時間，給充足緩衝)
    await page.waitForTimeout(2200);

    // 開啟「都市計畫分區」圖層。這個checkbox的DOM id每次讀取頁面都是隨機產生的
    // (例如"1a02f47ce41-layer-17")，所以一律用勾選框旁邊的文字「都市計畫分區」去找，
    // 而不是寫死id。圖層一開啟，色塊+文字標示會自動疊在地圖上，不需要額外點擊/查詢。
    const layerToggled = await page.evaluate(() => {
      const labels = Array.from(document.querySelectorAll('*')).filter(
        (el) => (el.textContent || '').trim() === '都市計畫分區' && el.children.length === 0
      );
      for (const l of labels) {
        let p = l;
        for (let i = 0; i < 5 && p; i++) {
          const cb = p.querySelector && p.querySelector('input[type="checkbox"]');
          if (cb) {
            if (!cb.checked) cb.click();
            return true;
          }
          p = p.parentElement;
        }
      }
      return false;
    });

    if (!layerToggled) {
      return { ok: false, error: 'layer_toggle_failed', message: '無法開啟都市計畫分區圖層，請稍後再試' };
    }

    // 等待都市計畫分區圖磚載入完成(這層圖資通常比底圖慢一些)
    await page.waitForTimeout(2800);

    // 隱藏會擋住地圖畫面的浮動面板(操作歷程暫存、圖層清單、都市計畫分區圖例+2D/3D切換鈕)，
    // 讓截圖畫面乾淨，方便使用者直接下載分享到LINE。這些都是穩定的id/class，不會隨頁面重載改變。
    await page.evaluate(() => {
      ['#MOPlistdiv', '#Mmainlayerlistdiv', '.esri-ui-top-left'].forEach((sel) => {
        const el = document.querySelector(sel);
        if (el) el.style.display = 'none';
      });
    });
    await page.waitForTimeout(300);

    const mapHandle = await page.$('#mapDiv');
    const buf = await (mapHandle || page).screenshot({ type: 'jpeg', quality: 85 });
    const mapImageBase64 = buf.toString('base64');

    return {
      ok: true,
      found: true,
      county: '臺中市',
      district,
      road,
      lane,
      houseNo,
      rawAttrs: attrs,
      mapImageBase64,
    };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// 臺中市都發局「都市計畫書圖整合查詢平台」(mcgbm.taichung.gov.tw) 截圖查詢。
//
// 這是繼158之後找到的第三條路：臺中市都市發展局另一個獨立子網域(跟158的
// lohas.taichung.gov.tw不同網域，且是Supabase Edge Function原本就已經連得到、
// 用來查建照/使照的同一個網域)，用「訪客帳號guest/guest」就能登入使用，
// 不需要個人申請。經瀏覽器實測(手動操作整個流程並確認結果正確)：
// 這個平台的「都市計畫分區」圖層預設就會疊在地圖上(不需要另外開圖層)，
// 且門牌定位下拉選單的「門牌號」選項本身的value就直接是地圖座標字串(例如
// "213563,2674808")，不需要像158那樣另外呼叫API把地址轉座標，操作流程
// 比158更單純、更不容易出錯(158那個ADDRLocation()比對bug這裡完全不會遇到)。
//
// 整體流程：
//   1. 用guest/guest登入(一般的表單登入，不在iframe裡，直接fill+click即可)。
//   2. 登入後的地圖頁面是「雙地圖比對」介面，實際地圖在一個叫leftIframe的
//      iframe裡(右邊還有一個rightIframe，我們不需要管)。先跳出「請選擇地圖
//      模式」彈窗，選2D(比3D省資源、載入快)。
//   3. 關閉歡迎彈窗(如果有出現)。
//   4. 切到「定位」頁籤、選「門牌定位」，依序選：行政區→路段(路名+段合併，
//      例如"西屯路二段"是同一個下拉選項，不像158是分開的)→(若地址有巷弄，
//      先選巷弄，選單會重新載入該巷弄底下的門牌)→門牌號，最後按「定位」，
//      網站會自動把地圖移動並插入紅色十字定位圖釘。
//   5. 隱藏底部會擋住地圖的查詢/分析浮動面板(id="main")，讓截圖畫面乾淨、
//      方便使用者直接下載分享到LINE，接著對地圖區域(#viewDiv)截圖。
//
// 這個網站所有查詢面板的下拉選單/按鈕都在leftIframe裡面，Playwright要透過
// page.frames()找到對應的frame物件，再用frame.evaluate()/frame.$()操作，
// 不能直接用page.evaluate()(那樣只會操作到最外層的index.html，抓不到選單)。
const TARGET_URL_MCGBM_LOGIN = 'https://mcgbm.taichung.gov.tw/tccgup/umap/Login/login.html';

async function screenshotZoningMcgbm(fullAddress) {
  const parsed = parseAddress158(fullAddress); // 地址格式與158共用同一套解析邏輯(縣市固定臺中市)
  if (!parsed) {
    return {
      ok: false,
      error: 'address_parse_failed',
      message:
        '無法解析地址，目前僅支援臺中市地址，且需完整門牌(例:臺中市西屯區西屯路二段297號)',
    };
  }
  const { district, road, lane, houseNo } = parsed;

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();

  try {
    await page.goto(TARGET_URL_MCGBM_LOGIN, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.fill('#user', 'guest');
    await page.fill('#pass', 'guest');
    await page.click('#loginBtn');
    await page.waitForTimeout(2000);

    // 登入後會導向雙地圖比對頁面，實際地圖操作介面在 leftIframe 裡，用輪詢等它出現。
    let leftFrame = null;
    for (let i = 0; i < 20 && !leftFrame; i++) {
      leftFrame = page.frames().find((f) => {
        try {
          return f.url() && f.url().includes('dualmap1.html');
        } catch (e) {
          return false;
        }
      });
      if (!leftFrame) await page.waitForTimeout(500);
    }
    if (!leftFrame) {
      return { ok: false, error: 'login_failed', message: '登入失敗或頁面載入異常，請稍後再試' };
    }
    await leftFrame.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForTimeout(1000);

    // 選擇地圖模式：2D(較快、較省資源)
    let modeClicked = false;
    for (let i = 0; i < 10 && !modeClicked; i++) {
      modeClicked = await leftFrame
        .evaluate(() => {
          const el = Array.from(document.querySelectorAll('*')).find(
            (e) => e.children.length === 0 && (e.textContent || '').trim() === '2D'
          );
          if (el) {
            el.click();
            return true;
          }
          return false;
        })
        .catch(() => false);
      if (!modeClicked) await page.waitForTimeout(500);
    }
    await page.waitForTimeout(2500);

    // 關閉歡迎彈窗(如果有)
    await leftFrame
      .evaluate(() => {
        const el = Array.from(document.querySelectorAll('*')).find(
          (e) => e.children.length === 0 && (e.textContent || '').trim() === '我知道了'
        );
        if (el) el.click();
      })
      .catch(() => {});
    await page.waitForTimeout(500);

    // 切到「定位」頁籤、選「門牌定位」
    await leftFrame
      .evaluate(() => {
        const tab = Array.from(document.querySelectorAll('*')).find(
          (e) => e.children.length === 0 && (e.textContent || '').trim() === '定位'
        );
        if (tab) tab.click();
      })
      .catch(() => {});
    await page.waitForTimeout(300);
    await leftFrame.evaluate(() => {
      const label = Array.from(document.querySelectorAll('*')).find(
        (e) => e.children.length === 0 && (e.textContent || '').trim() === '門牌定位'
      );
      if (label) label.click();
    });
    await page.waitForTimeout(300);

    // 選行政區(下拉選單id="seltownR")
    const districtResult = await leftFrame.evaluate((district) => {
      const sel = document.getElementById('seltownR');
      if (!sel) return 'no_element';
      const opt = Array.from(sel.options).find((o) => o.text === district);
      if (!opt) return 'no_option';
      sel.value = opt.value;
      const $ = window.$ || window.jQuery;
      if ($) $(sel).trigger('change');
      else sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    }, district);
    if (districtResult !== 'ok') {
      return { ok: false, error: 'district_not_found', message: `查無行政區選項:${district}` };
    }

    // 等路段選單(id="selroadsect")載入完成，再選路段(路名+段合併成單一選項)
    let roadResult = 'no_option';
    for (let i = 0; i < 20 && roadResult !== 'ok'; i++) {
      roadResult = await leftFrame.evaluate((road) => {
        const sel = document.getElementById('selroadsect');
        if (!sel) return 'no_element';
        const opt = Array.from(sel.options).find((o) => o.text === road);
        if (!opt) return 'no_option';
        sel.value = opt.value;
        const $ = window.$ || window.jQuery;
        if ($) $(sel).trigger('change');
        else sel.dispatchEvent(new Event('change', { bubbles: true }));
        return 'ok';
      }, road);
      if (roadResult !== 'ok') await page.waitForTimeout(300);
    }
    if (roadResult !== 'ok') {
      return { ok: false, error: 'road_not_found', message: `查無路段選項:${road}` };
    }
    await page.waitForTimeout(1000);

    // 若地址有巷弄，先選巷弄(id="selroadsect2")，選單文字是全形數字，比對前要正規化成半形
    if (lane) {
      let laneResult = 'no_option';
      for (let i = 0; i < 20 && laneResult !== 'ok'; i++) {
        laneResult = await leftFrame.evaluate((lane) => {
          function toHalf(s) {
            return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
          }
          const sel = document.getElementById('selroadsect2');
          if (!sel) return 'no_element';
          const opt = Array.from(sel.options).find((o) => toHalf(o.text) === lane);
          if (!opt) return 'no_option';
          sel.value = opt.value;
          const $ = window.$ || window.jQuery;
          if ($) $(sel).trigger('change');
          else sel.dispatchEvent(new Event('change', { bubbles: true }));
          return 'ok';
        }, lane);
        if (laneResult !== 'ok') await page.waitForTimeout(300);
      }
      if (laneResult !== 'ok') {
        return { ok: false, error: 'lane_not_found', message: `查無巷弄選項:${lane}` };
      }
      await page.waitForTimeout(1000);
    }

    // 選門牌號(id="selroadsect3")。這個選單的option value本身就是地圖座標字串("X,Y")，
    // 不需要再另外查座標，選好後點「定位」按鈕網站就會自己把地圖移過去。
    let houseResult = 'no_option';
    for (let i = 0; i < 20 && houseResult !== 'ok'; i++) {
      houseResult = await leftFrame.evaluate((houseNo) => {
        function toHalf(s) {
          return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
        }
        const sel = document.getElementById('selroadsect3');
        if (!sel) return 'no_element';
        const opt = Array.from(sel.options).find((o) => toHalf(o.text) === houseNo);
        if (!opt) return 'no_option';
        sel.value = opt.value;
        const $ = window.$ || window.jQuery;
        if ($) $(sel).trigger('change');
        else sel.dispatchEvent(new Event('change', { bubbles: true }));
        return 'ok';
      }, houseNo);
      if (houseResult !== 'ok') await page.waitForTimeout(300);
    }
    if (houseResult !== 'ok') {
      return { ok: false, error: 'address_not_found', message: '查無此門牌地址，請確認地址是否正確' };
    }

    // 點擊面板上目前顯示中的「定位」按鈕。頁面同時存在4個文字是「定位」的按鈕
    // (分屬地號定位/門牌定位/計畫區定位/坐標定位四個分頁)，只有目前這個分頁的是可見的，
    // 用 offsetParent !== null 篩出真正可見、可點的那一個。
    const clickedLocate = await leftFrame.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button')).filter(
        (b) => (b.textContent || '').trim() === '定位' && b.offsetParent !== null
      );
      if (!btns.length) return false;
      btns[0].click();
      return true;
    });
    if (!clickedLocate) {
      return { ok: false, error: 'locate_button_not_found', message: '找不到定位按鈕，請稍後再試' };
    }

    // 等待地圖移動+都市計畫分區圖層(預設已開啟)渲染完成
    await page.waitForTimeout(2800);

    // 隱藏底部會擋住地圖的查詢/分析浮動面板(穩定的id="main")，讓截圖畫面乾淨
    await leftFrame
      .evaluate(() => {
        const panel = document.getElementById('main');
        if (panel) panel.style.display = 'none';
      })
      .catch(() => {});
    await page.waitForTimeout(300);

    const viewHandle = await leftFrame.$('#viewDiv');
    const buf = await (viewHandle || page).screenshot({ type: 'jpeg', quality: 85 });
    const mapImageBase64 = buf.toString('base64');

    return {
      ok: true,
      found: true,
      county: '臺中市',
      district,
      road,
      lane,
      houseNo,
      mapImageBase64,
    };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// 臺中市政府「空間地圖查詢系統」(gismap.taichung.gov.tw) 截圖查詢。
//
// 這是使用者自己找到的第四條路，跟158(lohas)、書圖平台(mcgbm)都是不同子網域，
// 完全公開不需要登入(連guest帳號都不用)。左側選單「地圖定位→門牌定位」查地址，
// 「圖層控制→土地發展→使用分區(以正式公告訊息為準)」開啟都市計畫使用分區圖層
// (checkbox固定id="G67_USE_P")，圖層會疊上色塊+簡短分區代碼標籤(例如「住三之二」，
// 點擊該色塊附近會浮出完整名稱如「第三之二種住宅區」)。已用Chrome實測整套流程成功。
//
// 跟158/mcgbm一樣，這個網站的下拉選單都是同一支共用元件(所有側邊欄功能的
// 下拉選單同時存在於DOM中，只有目前開啟的面板那組是可見的)，且選項value可能是
// 序列化壞掉的物件(例如路段選單option的value都是字面上的"[object Object]"字串，
// 無法直接用value比對/設定)，實際運作邏輯是這個網站的前端程式監聽change事件時
// 讀取的是selectedIndex(而不是value)去查內部陣列取得真正資料。所以這裡改用
// 「設定selectedIndex＋dispatch change事件」的方式驅動選單，而不是設value。
const TARGET_URL_GISMAP = 'https://gismap.taichung.gov.tw/address/index.html';

async function screenshotZoningGismap(fullAddress) {
  const parsed = parseAddress158(fullAddress); // 地址格式與158共用同一套解析邏輯(縣市固定臺中市)
  if (!parsed) {
    return {
      ok: false,
      error: 'address_parse_failed',
      message:
        '無法解析地址，目前僅支援臺中市地址，且需完整門牌(例:臺中市西屯區西屯路二段297號)',
    };
  }
  const { district, road, lane, houseNo } = parsed;

  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();

  try {
    await page.goto(TARGET_URL_GISMAP, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // 進站公告彈窗，按「關閉」關掉(沒出現就跳過)
    await page.waitForTimeout(1000);
    await page
      .evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button, a')).find(
          (b) => (b.textContent || '').trim() === '關閉' && b.offsetParent !== null
        );
        if (btn) btn.click();
      })
      .catch(() => {});
    await page.waitForTimeout(300);

    // 側邊欄「地圖定位」→「門牌定位」
    await page.evaluate(() => {
      const item = Array.from(document.querySelectorAll('*')).find(
        (e) => e.children.length === 0 && (e.textContent || '').trim() === '地圖定位'
      );
      if (item) item.click();
    });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const item = Array.from(document.querySelectorAll('*')).find(
        (e) => e.children.length === 0 && (e.textContent || '').trim() === '門牌定位'
      );
      if (item) item.click();
    });
    await page.waitForTimeout(500);

    // 選行政區：目前可見的下拉選單中，符合「30個選項、第二個選項是縣市轄區名稱」特徵的那個
    const districtResult = await page.evaluate((district) => {
      const selects = Array.from(document.querySelectorAll('select')).filter((s) => s.offsetParent !== null);
      const sel = selects.find((s) => s.options.length === 30 && s.options[1] && s.options[1].text.endsWith('區'));
      if (!sel) return 'no_element';
      const opt = Array.from(sel.options).find((o) => o.text === district);
      if (!opt) return 'no_option';
      sel.selectedIndex = opt.index;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    }, district);
    if (districtResult !== 'ok') {
      return { ok: false, error: 'district_not_found', message: `查無行政區選項:${district}` };
    }
    await page.waitForTimeout(800);

    // 選路段：目前可見選單中，選項數最多(通常數百筆)、格式為「行政區-路名」的那個
    let roadResult = 'no_option';
    const roadLabel = `${district}-${road}`;
    for (let i = 0; i < 20 && roadResult !== 'ok'; i++) {
      roadResult = await page.evaluate(
        ({ roadLabel }) => {
          const selects = Array.from(document.querySelectorAll('select')).filter((s) => s.offsetParent !== null);
          const sel = selects.reduce((a, b) => (b.options.length > a.options.length ? b : a));
          if (!sel || sel.options.length < 10) return 'no_element';
          const opt = Array.from(sel.options).find((o) => o.text === roadLabel);
          if (!opt) return 'no_option';
          sel.selectedIndex = opt.index;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return 'ok';
        },
        { roadLabel }
      );
      if (roadResult !== 'ok') await page.waitForTimeout(300);
    }
    if (roadResult !== 'ok') {
      return { ok: false, error: 'road_not_found', message: `查無路段選項:${roadLabel}` };
    }
    await page.waitForTimeout(800);

    // 若地址有巷弄，選巷(這個網站巷/弄是分開兩個選單，都跟在路段選單後面，且會先出現才是門牌輸入框)
    if (lane) {
      const laneMatch = lane.match(/^(\d+(?:之\d+)?巷)(\d+(?:之\d+)?弄)?$/);
      const laneOnly = laneMatch ? laneMatch[1] : lane;
      const alleyOnly = laneMatch ? laneMatch[2] : '';
      let laneResult = 'no_option';
      for (let i = 0; i < 20 && laneResult !== 'ok'; i++) {
        laneResult = await page.evaluate((laneOnly) => {
          function toHalf(s) {
            return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
          }
          const selects = Array.from(document.querySelectorAll('select')).filter((s) => s.offsetParent !== null);
          // 巷選單：選項文字含「巷」、選項數介於2~200之間(路段選單本身選項數遠大於這個範圍)
          const sel = selects.find(
            (s) => s.options.length > 1 && s.options.length < 300 && Array.from(s.options).some((o) => o.text.includes('巷'))
          );
          if (!sel) return 'no_element';
          const opt = Array.from(sel.options).find((o) => toHalf(o.text) === laneOnly);
          if (!opt) return 'no_option';
          sel.selectedIndex = opt.index;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return 'ok';
        }, laneOnly);
        if (laneResult !== 'ok') await page.waitForTimeout(300);
      }
      if (laneResult !== 'ok') {
        return { ok: false, error: 'lane_not_found', message: `查無巷選項:${laneOnly}` };
      }
      await page.waitForTimeout(600);

      if (alleyOnly) {
        let alleyResult = 'no_option';
        for (let i = 0; i < 20 && alleyResult !== 'ok'; i++) {
          alleyResult = await page.evaluate((alleyOnly) => {
            function toHalf(s) {
              return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
            }
            const selects = Array.from(document.querySelectorAll('select')).filter((s) => s.offsetParent !== null);
            const sel = selects.find(
              (s) => s.options.length > 1 && s.options.length < 300 && Array.from(s.options).some((o) => o.text.includes('弄'))
            );
            if (!sel) return 'no_element';
            const opt = Array.from(sel.options).find((o) => toHalf(o.text) === alleyOnly);
            if (!opt) return 'no_option';
            sel.selectedIndex = opt.index;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return 'ok';
          }, alleyOnly);
          if (alleyResult !== 'ok') await page.waitForTimeout(300);
        }
        if (alleyResult !== 'ok') {
          return { ok: false, error: 'alley_not_found', message: `查無弄選項:${alleyOnly}` };
        }
        await page.waitForTimeout(600);
      }
    }

    // 填「號」輸入框(目前可見的文字輸入框中，不是路段關鍵字搜尋框的那個)
    const houseInputResult = await page.evaluate((houseNo) => {
      const inputs = Array.from(document.querySelectorAll('input[type=text], input:not([type])')).filter(
        (i) => i.offsetParent !== null && i.placeholder !== '路段關鍵字'
      );
      const input = inputs[inputs.length - 1];
      if (!input) return 'no_element';
      input.value = houseNo;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    }, houseNo);
    if (houseInputResult !== 'ok') {
      return { ok: false, error: 'house_input_not_found', message: '找不到門牌號輸入框，請稍後再試' };
    }

    // 點「搜尋」按鈕
    const searchClicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button, a')).find(
        (b) => (b.textContent || '').trim() === '搜尋' && b.offsetParent !== null
      );
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    });
    if (!searchClicked) {
      return { ok: false, error: 'search_button_not_found', message: '找不到搜尋按鈕，請稍後再試' };
    }
    await page.waitForTimeout(1200);

    // 在搜尋結果列表中找完全符合門牌號(不含「之X」的那筆，例如查297號不要選到297之1號)的「定位」按鈕並點擊
    // 這個網站的搜尋結果是<table>，每列<tr>裡第一個<td>是門牌地址文字、另一個<td>放「定位」按鈕。
    // 踩過兩個雷：①門牌號用全形數字(例如"２９７號")，比對前要先轉成半形；②一開始直接拿整個<tr>的
    // textContent去比對，結果整列文字其實是「西屯區...２９７號定位」(button自己的文字"定位"也算進去)，
    // 導致永遠對不上"297號"結尾，改成只取第一個<td>(地址欄)的文字來比對就正常了。
    const locateClicked = await page.evaluate((houseNo) => {
      function toHalf(s) {
        return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
      }
      const targetSuffix = houseNo + '號';
      const rows = Array.from(document.querySelectorAll('tr')).filter((tr) => {
        if (tr.offsetParent === null) return false;
        const addrCell = tr.querySelector('td');
        if (!addrCell) return false;
        return toHalf((addrCell.textContent || '').trim()).endsWith(targetSuffix);
      });
      for (const row of rows) {
        const btn = Array.from(row.querySelectorAll('button, a')).find((b) => (b.textContent || '').trim() === '定位');
        if (btn) {
          btn.click();
          return true;
        }
      }
      return false;
    }, houseNo);
    if (!locateClicked) {
      return { ok: false, error: 'address_not_found', message: '查無此門牌地址，請確認地址是否正確' };
    }
    await page.waitForTimeout(2000);

    // 開啟「使用分區(以正式公告訊息為準)」都市計畫使用分區圖層(固定id=G67_USE_P)
    const layerChecked = await page.evaluate(() => {
      const cb = document.getElementById('G67_USE_P');
      if (!cb) return false;
      if (!cb.checked) cb.click();
      return true;
    });
    if (!layerChecked) {
      return { ok: false, error: 'layer_toggle_failed', message: '無法開啟使用分區圖層，請稍後再試' };
    }

    // 等待分區色塊圖磚載入完成
    await page.waitForTimeout(2500);

    // 關閉「門牌定位」側邊搜尋面板，讓截圖乾淨一點(只有地圖本身，不要連同地址搜尋清單一起截進去)。
    // 注意：#fraMap其實是整個頁面的主容器(包含側邊選單、頂部banner)，不是單純的地圖畫布，
    // 所以真正決定畫面乾不乾淨的關鍵是「有沒有先關閉搜尋面板」，不是換截圖的目標元素。
    // 關閉面板後地圖容器會重新調整寬度，圖磚需要一點時間重新載入，所以要多等一下再截圖。
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button, a')).find(
        (b) => (b.textContent || '').trim() === '關閉' && b.offsetParent !== null
      );
      if (btn) btn.click();
    });
    await page.waitForTimeout(2500);

    const mapHandle = await page.$('#fraMap');
    const buf = await (mapHandle || page).screenshot({ type: 'jpeg', quality: 85 });
    const mapImageBase64 = buf.toString('base64');

    return {
      ok: true,
      found: true,
      county: '臺中市',
      district,
      road,
      lane,
      houseNo,
      mapImageBase64,
    };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

app.get('/health', (req, res) => res.json({ ok: true }));

// 除錯用：純粹測試 Render 主機本身(不透過瀏覽器，只用 Node 內建 fetch)能不能連到158網站。
// 用來區分「Render連不到158網站(整台主機網路問題)」還是「只有Playwright瀏覽器連不到」。
app.get('/diag158', async (req, res) => {
  const targets = [
    'https://lohas.taichung.gov.tw/webgis/',
    'https://luz.nlma.gov.tw/web/default.aspx',
    'https://mcgbm.taichung.gov.tw/tccgup/umap/Login/login.html',
    'https://gismap.taichung.gov.tw/address/index.html',
  ];
  const results = {};
  for (const url of targets) {
    const started = Date.now();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      results[url] = { ok: true, status: r.status, ms: Date.now() - started };
    } catch (e) {
      results[url] = { ok: false, error: String((e && e.message) || e), ms: Date.now() - started };
    }
  }
  res.json(results);
});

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

app.post('/lookup158', async (req, res) => {
  if (!SHARED_SECRET || req.headers['x-shared-secret'] !== SHARED_SECRET) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  const fullAddress = req.body && req.body.address;
  if (!fullAddress || typeof fullAddress !== 'string') {
    return res.status(400).json({ ok: false, error: 'missing_address', message: '缺少 address 參數' });
  }

  try {
    const result = await enqueue(() => screenshotZoning158(fullAddress));
    res.json(result);
  } catch (e) {
    console.error('lookup158 error:', e);
    res.status(500).json({ ok: false, error: 'internal_error', message: String((e && e.message) || e) });
  }
});

app.post('/lookupMcgbm', async (req, res) => {
  if (!SHARED_SECRET || req.headers['x-shared-secret'] !== SHARED_SECRET) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  const fullAddress = req.body && req.body.address;
  if (!fullAddress || typeof fullAddress !== 'string') {
    return res.status(400).json({ ok: false, error: 'missing_address', message: '缺少 address 參數' });
  }

  try {
    const result = await enqueue(() => screenshotZoningMcgbm(fullAddress));
    res.json(result);
  } catch (e) {
    console.error('lookupMcgbm error:', e);
    res.status(500).json({ ok: false, error: 'internal_error', message: String((e && e.message) || e) });
  }
});

app.post('/lookupGismap', async (req, res) => {
  if (!SHARED_SECRET || req.headers['x-shared-secret'] !== SHARED_SECRET) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  const fullAddress = req.body && req.body.address;
  if (!fullAddress || typeof fullAddress !== 'string') {
    return res.status(400).json({ ok: false, error: 'missing_address', message: '缺少 address 參數' });
  }

  try {
    const result = await enqueue(() => screenshotZoningGismap(fullAddress));
    res.json(result);
  } catch (e) {
    console.error('lookupGismap error:', e);
    res.status(500).json({ ok: false, error: 'internal_error', message: String((e && e.message) || e) });
  }
});

app.listen(PORT, () => {
  console.log(`zoning-lookup-service listening on port ${PORT}`);
});
