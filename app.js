/**
 * TW_Project 外勤業務附近地圖 — 前端應用程式 (app.js)
 *
 * 【部署前必改】
 * 請將下方 API_URL 替換成您部署 WebApi.js 後取得的 Google Apps Script 網頁應用程式網址
 * (格式如: https://script.google.com/macros/s/AKfycb.../exec)
 */
const API_URL = 'https://script.google.com/macros/s/AKfycbzsCrkC-FV2TMMXTN0WXTSdbsutKgmwwC43v7-DcWahSJHCKe4HaoRQYo3aTkOIJhhk/exec';

const STORAGE_KEYS = {
  PASSCODE: 'tw_project_map_passcode_v1',
  DATA_CACHE: 'tw_project_map_data_v1'
};

// 全域狀態
const state = {
  passcode: '',
  rawData: null,
  projects: [],
  filtered: [],
  mode: 'site',            // 'site' | 'vendor' | 'both'
  showAssigned: false,     // 預設隱藏已建檔，僅顯示 New
  radiusKm: 0,             // 0 = 不限
  search: '',
  category: '',
  city: '',
  territory: '',
  sort: 'date',            // 'distance' | 'date' | 'amount'
  userCoords: null,        // { lat, lng }
  mobileView: 'map'        // 'map' | 'list'
};

let map = null;
let clusterGroup = null;
let userMarker = null;
let markerIndex = new Map(); // `${projectId}|${pinType}` -> Leaflet marker

// DOM 快捷參照
const $ = (id) => document.getElementById(id);

document.addEventListener('DOMContentLoaded', () => {
  initAuthFlow();
  bindEvents();
});

// ============================================================================
// 1. 通行碼驗證與初始化
// ============================================================================

function isApiConfigured() {
  return API_URL && API_URL.startsWith('https://script.google.com/');
}

function initAuthFlow() {
  if (!isApiConfigured()) {
    $('api-not-configured-box').classList.remove('hidden');
  }

  const savedPasscode = localStorage.getItem(STORAGE_KEYS.PASSCODE);
  if (savedPasscode && isApiConfigured()) {
    state.passcode = savedPasscode;
    enterAppAndLoad(false);
    return;
  }

  $('auth-overlay').classList.remove('hidden');
  $('app').classList.add('hidden');
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const input = $('passcode-input');
  const code = input.value.trim();
  const errBox = $('auth-error');
  const btn = $('auth-submit-btn');

  errBox.classList.add('hidden');

  if (!isApiConfigured()) {
    errBox.textContent = '請先在 app.js 設定 Google Apps Script 網頁應用程式網址 (API_URL)。';
    errBox.classList.remove('hidden');
    return;
  }

  if (!code) {
    errBox.textContent = '請輸入通行碼';
    errBox.classList.remove('hidden');
    return;
  }

  btn.disabled = true;
  btn.textContent = '驗證中...';

  try {
    const data = await fetchFromApi(code, false);
    if (!data.ok) {
      errBox.textContent = data.message || '通行碼錯誤，請重新輸入';
      errBox.classList.remove('hidden');
      input.select();
      return;
    }

    state.passcode = code;
    localStorage.setItem(STORAGE_KEYS.PASSCODE, code);
    saveLocalCache(data);

    $('auth-overlay').classList.add('hidden');
    $('app').classList.remove('hidden');
    initMapIfNeeded();
    applyApiData(data);
    showToast('✅ 驗證成功，已載入近 60 天資料');
  } catch (err) {
    errBox.textContent = '無法連線至伺服器：' + err.message;
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = '驗證並進入地圖';
  }
}

async function enterAppAndLoad(forceRefresh) {
  $('auth-overlay').classList.add('hidden');
  $('app').classList.remove('hidden');
  initMapIfNeeded();

  // 1. 先從本機快取秒開
  const cached = loadLocalCache();
  if (cached && cached.ok && !forceRefresh) {
    applyApiData(cached);
    $('status-subtitle').textContent = `已從快取載入・背景更新中...`;
  } else {
    $('status-subtitle').textContent = '正在連線讀取試算表...';
  }

  // 2. 背景抓取最新資料
  try {
    const fresh = await fetchFromApi(state.passcode, forceRefresh);
    if (!fresh.ok) {
      if (fresh.error === 'UNAUTHORIZED') {
        localStorage.removeItem(STORAGE_KEYS.PASSCODE);
        localStorage.removeItem(STORAGE_KEYS.DATA_CACHE);
        $('app').classList.add('hidden');
        $('auth-overlay').classList.remove('hidden');
        $('auth-error').textContent = '通行碼已變更或失效，請重新輸入';
        $('auth-error').classList.remove('hidden');
        return;
      }
      showToast('⚠️ 更新失敗：' + (fresh.message || '未知錯誤'));
      return;
    }
    saveLocalCache(fresh);
    applyApiData(fresh);
    if (forceRefresh) {
      showToast(`🔄 已更新完成（共 ${fresh.total} 筆）`);
    }
  } catch (err) {
    if (!cached) {
      $('status-subtitle').textContent = '連線失敗，請檢查網路後重試';
    }
    showToast('⚠️ 網路連線異常，目前顯示離線快取');
  }
}

async function fetchFromApi(passcode, forceRefresh) {
  const url = `${API_URL}?passcode=${encodeURIComponent(passcode)}${forceRefresh ? '&refresh=1' : ''}`;
  const resp = await fetch(url, { method: 'GET' });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  return await resp.json();
}

function saveLocalCache(data) {
  try {
    localStorage.setItem(STORAGE_KEYS.DATA_CACHE, JSON.stringify(data));
  } catch (e) { }
}

function loadLocalCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.DATA_CACHE);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

// ============================================================================
// 2. 地圖初始化 (戶外清晰版 CartoDB Voyager)
// ============================================================================

function initMapIfNeeded() {
  if (map) {
    setTimeout(() => map.invalidateSize(), 120);
    return;
  }

  map = L.map('map', {
    center: [23.8, 120.95],
    zoom: 8,
    zoomControl: true
  });

  // 戶外清晰免金鑰底圖：預設使用台灣國土測繪中心「通用版電子地圖」(繁體中文超清楚)，另附 OpenStreetMap 可切換
  const nlscLayer = L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', {
    attribution: '&copy; 內政部國土測繪中心 (NLSC)',
    maxZoom: 19
  });

  const osmLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19
  });

  nlscLayer.addTo(map);
  L.control.layers({
    '台灣電子地圖': nlscLayer,
    'OpenStreetMap': osmLayer
  }, null, { position: 'topright' }).addTo(map);

  clusterGroup = L.markerClusterGroup({
    maxClusterRadius: 42,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false
  });
  map.addLayer(clusterGroup);
}

// ============================================================================
// 3. 事件綁定
// ============================================================================

function bindEvents() {
  $('auth-form').addEventListener('submit', handleAuthSubmit);

  // 定位按鈕
  $('locate-btn').addEventListener('click', requestUserLocation);

  // 重新整理
  $('refresh-btn').addEventListener('click', () => {
    showToast('🔄 正在重新抓取試算表資料...');
    enterAppAndLoad(true);
  });

  // 登出 / 清除通行碼
  $('logout-btn').addEventListener('click', () => {
    if (!confirm('確定要清除本機記住的通行碼並登出嗎？')) return;
    localStorage.removeItem(STORAGE_KEYS.PASSCODE);
    localStorage.removeItem(STORAGE_KEYS.DATA_CACHE);
    state.passcode = '';
    $('passcode-input').value = '';
    $('app').classList.add('hidden');
    $('auth-overlay').classList.remove('hidden');
  });

  // 模式切換：案場 / 廠商 / 兩者同時
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.mode = btn.dataset.mode;
      applyFiltersAndRender(true);
    });
  });

  // 顯示已建檔切換開關
  $('show-assigned-toggle').addEventListener('change', (e) => {
    state.showAssigned = e.target.checked;
    const tSelect = $('territory-filter');
    if (state.showAssigned) {
      tSelect.disabled = false;
    } else {
      tSelect.disabled = true;
      tSelect.value = '';
      state.territory = '';
    }
    applyFiltersAndRender(false);
  });

  // 篩選面板展開/收合
  $('toggle-filters-btn').addEventListener('click', () => {
    const panel = $('filters-panel');
    const isHidden = panel.classList.toggle('hidden');
    $('toggle-filters-btn').classList.toggle('open', !isHidden);
    $('toggle-filters-btn').setAttribute('aria-expanded', String(!isHidden));
    if (map) setTimeout(() => map.invalidateSize(), 150);
  });

  // 距離快選
  document.querySelectorAll('#radius-bar .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#radius-bar .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.radiusKm = Number(chip.dataset.radius || 0);
      applyFiltersAndRender(false);
    });
  });

  // 搜尋與下拉篩選
  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value.trim().toLowerCase();
    applyFiltersAndRender(false);
  });

  $('category-filter').addEventListener('change', (e) => {
    state.category = e.target.value;
    applyFiltersAndRender(false);
  });

  $('city-filter').addEventListener('change', (e) => {
    state.city = e.target.value;
    applyFiltersAndRender(false);
  });

  $('territory-filter').addEventListener('change', (e) => {
    state.territory = e.target.value;
    applyFiltersAndRender(false);
  });

  $('sort-select').addEventListener('change', (e) => {
    state.sort = e.target.value;
    if (state.sort === 'distance' && !state.userCoords) {
      requestUserLocation();
      return;
    }
    applyFiltersAndRender(false);
  });

  $('reset-filters-btn').addEventListener('click', () => {
    state.search = '';
    state.category = '';
    state.city = '';
    state.territory = '';
    state.radiusKm = 0;
    $('search-input').value = '';
    $('category-filter').value = '';
    $('city-filter').value = '';
    $('territory-filter').value = '';
    document.querySelectorAll('#radius-bar .chip').forEach((c) => {
      c.classList.toggle('active', c.dataset.radius === '0');
    });
    applyFiltersAndRender(false);
  });

  // 手機版 視圖切換 (地圖 / 列表)
  document.querySelectorAll('.view-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      switchMobileView(tab.dataset.view);
    });
  });
}

function switchMobileView(view) {
  state.mobileView = view;
  document.querySelector('.workspace').setAttribute('data-mobile-view', view);
  $('tab-map-btn').classList.toggle('active', view === 'map');
  $('tab-list-btn').classList.toggle('active', view === 'list');
  if (view === 'map' && map) {
    setTimeout(() => map.invalidateSize(), 100);
  }
}

// ============================================================================
// 4. GPS 定位與距離計算
// ============================================================================

function requestUserLocation() {
  if (!navigator.geolocation) {
    showToast('⚠️ 您的瀏覽器不支援 GPS 定位');
    return;
  }

  const btn = $('locate-btn');
  btn.querySelector('.gps-text').textContent = '定位中...';

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.userCoords = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude
      };
      btn.classList.add('active');
      btn.querySelector('.gps-text').textContent = '已定位';
      $('radius-bar').classList.remove('hidden');

      // 定位成功自動切換為「距離最近」排序
      state.sort = 'distance';
      $('sort-select').value = 'distance';

      updateUserMarker();
      applyFiltersAndRender(false);

      if (map) {
        map.setView([state.userCoords.lat, state.userCoords.lng], 12);
      }
      showToast('📍 已定位！已依距離由近到遠排序');
    },
    (err) => {
      btn.querySelector('.gps-text').textContent = '定位';
      let msg = '無法取得 GPS 定位';
      if (err.code === 1) msg = '請在瀏覽器允許「位置權限」才能定位附近案場';
      showToast('⚠️ ' + msg);
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
  );
}

function updateUserMarker() {
  if (!map || !state.userCoords) return;
  const icon = L.divIcon({
    className: '',
    html: '<div class="user-pulse"></div>',
    iconSize: [18, 18],
    iconAnchor: [9, 9]
  });

  if (userMarker) {
    userMarker.setLatLng([state.userCoords.lat, state.userCoords.lng]);
  } else {
    userMarker = L.marker([state.userCoords.lat, state.userCoords.lng], {
      icon: icon,
      zIndexOffset: 1000
    }).addTo(map).bindPopup('<strong>📍 您目前的位置</strong>');
  }
}

function calcDistanceKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getEffectiveDistanceKm(project) {
  if (!state.userCoords) return null;
  const { lat, lng } = state.userCoords;
  const dSite = project.site ? calcDistanceKm(lat, lng, project.site.lat, project.site.lng) : null;
  const dVendor = project.vendorLoc ? calcDistanceKm(lat, lng, project.vendorLoc.lat, project.vendorLoc.lng) : null;

  if (state.mode === 'site') return dSite;
  if (state.mode === 'vendor') return dVendor;
  if (dSite !== null && dVendor !== null) return Math.min(dSite, dVendor);
  return dSite !== null ? dSite : dVendor;
}

// ============================================================================
// 5. 套用資料、篩選、排序與畫面渲染
// ============================================================================

function applyApiData(data) {
  state.rawData = data;
  state.projects = data.projects || [];

  const shortTime = (data.updatedAt || '-').replace(/^\d{4}\//, '');
  $('status-subtitle').textContent = `${shortTime}・近60天 ${data.total || 0} 筆`;
  $('assigned-count-badge').textContent = `(${data.assignedCount || 0})`;

  const hint = $('missing-geo-hint');
  if (data.missingGeoCount > 0) {
    hint.textContent = `尚有 ${data.missingGeoCount} 筆待補精準座標`;
    hint.classList.remove('hidden');
  } else {
    hint.classList.add('hidden');
  }

  populateSelect($('category-filter'), data.categories || [], '全部類別', state.category);
  populateSelect($('city-filter'), data.cities || [], '全部縣市', state.city);

  const tSelect = $('territory-filter');
  populateSelect(tSelect, ['New (未建檔)', ...(data.territories || [])], '全部 Territory', state.territory);
  tSelect.disabled = !state.showAssigned;

  applyFiltersAndRender(true);
}

function populateSelect(selectEl, items, defaultLabel, currentVal) {
  selectEl.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = defaultLabel;
  selectEl.appendChild(def);

  items.forEach((item) => {
    const opt = document.createElement('option');
    opt.value = item;
    opt.textContent = item;
    selectEl.appendChild(opt);
  });

  selectEl.value = currentVal || '';
}

function applyFiltersAndRender(fitBounds) {
  let list = state.projects.slice();

  // 1. Territory 過濾：預設僅顯示 New
  if (!state.showAssigned) {
    list = list.filter((p) => p.isNew);
  } else if (state.territory) {
    if (state.territory === 'New (未建檔)') {
      list = list.filter((p) => p.isNew);
    } else {
      list = list.filter((p) => p.territory === state.territory);
    }
  }

  // 2. 工程類別
  if (state.category) {
    list = list.filter((p) => p.categories && p.categories.includes(state.category));
  }

  // 3. 縣市
  if (state.city) {
    list = list.filter((p) => p.city === state.city);
  }

  // 4. 關鍵字搜尋
  if (state.search) {
    const kw = state.search;
    list = list.filter((p) =>
      (p.name || '').toLowerCase().includes(kw) ||
      (p.vendor || '').toLowerCase().includes(kw) ||
      (p.agency || '').toLowerCase().includes(kw) ||
      (p.city || '').toLowerCase().includes(kw) ||
      (p.territory || '').toLowerCase().includes(kw)
    );
  }

  // 5. 計算距離 & 距離半徑過濾
  list = list.map((p) => ({
    ...p,
    _distKm: getEffectiveDistanceKm(p)
  }));

  if (state.userCoords && state.radiusKm > 0) {
    list = list.filter((p) => p._distKm !== null && p._distKm <= state.radiusKm);
  }

  // 6. 排序
  if (state.sort === 'distance' && state.userCoords) {
    list.sort((a, b) => {
      if (a._distKm === null && b._distKm === null) return b.dateTs - a.dateTs;
      if (a._distKm === null) return 1;
      if (b._distKm === null) return -1;
      return a._distKm - b._distKm;
    });
  } else if (state.sort === 'amount') {
    list.sort((a, b) => (b.amountNum || 0) - (a.amountNum || 0));
  } else {
    list.sort((a, b) => (b.dateTs || 0) - (a.dateTs || 0));
  }

  state.filtered = list;
  updateActiveFilterBadge();
  renderCards();
  renderMapMarkers(fitBounds);
}

function updateActiveFilterBadge() {
  let count = 0;
  if (state.search) count++;
  if (state.category) count++;
  if (state.city) count++;
  if (state.territory) count++;
  const badge = $('active-filter-badge');
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count === 0);
}

// ============================================================================
// 6. 渲染列表卡片
// ============================================================================

function renderCards() {
  const container = $('cards-container');
  const total = state.filtered.length;

  $('result-summary').textContent = `顯示 ${total} 筆${state.showAssigned ? '（含已建檔）' : '（僅未建檔 New）'}`;
  $('list-count-pill').textContent = String(total);

  if (total === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🔍</div>
        <div><strong>找不到符合條件的案場或廠商</strong></div>
        <p style="font-size:13px;margin-top:6px;">試試調整篩選條件、放寬距離，或開啟「顯示已建檔」開關。</p>
      </div>
    `;
    return;
  }

  const fragment = document.createDocumentFragment();
  state.filtered.forEach((p) => {
    const card = document.createElement('article');
    card.className = 'project-card';
    card.dataset.id = p.id;

    const territoryBadge = p.isNew
      ? `<span class="badge badge-new">NEW 未建檔</span>`
      : `<span class="badge badge-assigned">${escapeHtml(p.territory)}</span>`;

    const catBadges = (p.categories || [])
      .map((c) => `<span class="badge badge-cat">${escapeHtml(c)}</span>`)
      .join('');

    const distBadge = p._distKm !== null
      ? `<span class="badge badge-dist">${formatDistance(p._distKm)}</span>`
      : '';

    const precBadge = buildPrecisionBadge(p);
    const navButtons = buildNavButtonsHtml(p);

    card.innerHTML = `
      <div class="card-top">
        ${territoryBadge}
        ${catBadges}
        ${precBadge}
        ${distBadge}
      </div>
      <h2 class="card-title">${escapeHtml(p.name)}</h2>
      <div class="card-meta">
        <div class="meta-row"><span class="meta-label">得標廠商</span><span><strong>${escapeHtml(p.vendor || '—')}</strong></span></div>
        <div class="meta-row"><span class="meta-label">招標機關</span><span>${escapeHtml(p.agency || '—')}（${escapeHtml(p.city || '—')}）</span></div>
        <div class="meta-row"><span class="meta-label">決標金額</span><span class="meta-amount">${escapeHtml(p.amountText || '—')}</span></div>
        <div class="meta-row"><span class="meta-label">決標日期</span><span>${escapeHtml(p.date)}（${p.ageDays} 天前）${p.schedule ? '・' + escapeHtml(p.schedule) : ''}</span></div>
      </div>
      <div class="card-actions">
        ${navButtons}
        ${p.url ? `<a class="action-btn action-pcc" href="${escapeAttr(p.url)}" target="_blank" rel="noopener noreferrer">📄 看採購網原文</a>` : ''}
      </div>
    `;

    // 點卡片非按鈕區域 -> 跳至地圖標記
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      focusProjectOnMap(p);
    });

    fragment.appendChild(card);
  });

  container.innerHTML = '';
  container.appendChild(fragment);
}

function buildPrecisionBadge(p) {
  if (state.mode === 'vendor') {
    if (p.vendorLoc) {
      return `<span class="badge-prec prec-vendor">🏭 廠商地址</span>`;
    }
    return `<span class="badge-prec prec-city">⚠️ 尚無廠商座標</span>`;
  }
  const prec = p.site ? p.site.precision : '';
  if (prec === '精準案場') return `<span class="badge-prec prec-exact">📍 精準案場</span>`;
  if (prec === '招標機關') return `<span class="badge-prec prec-agency">🏢 招標機關</span>`;
  if (prec === '縣市參考') return `<span class="badge-prec prec-city">🗺️ 縣市參考</span>`;
  return '';
}

function buildNavButtonsHtml(p) {
  const btns = [];
  if ((state.mode === 'site' || state.mode === 'both') && p.site) {
    const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${p.site.lat},${p.site.lng}`;
    const label = state.mode === 'both' ? '🧭 導航案場' : '🧭 導航';
    btns.push(`<a class="action-btn action-nav-site" href="${navUrl}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  }
  if ((state.mode === 'vendor' || state.mode === 'both') && p.vendorLoc) {
    const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${p.vendorLoc.lat},${p.vendorLoc.lng}`;
    const label = state.mode === 'both' ? '🧭 導航廠商' : '🧭 導航';
    btns.push(`<a class="action-btn action-nav-vendor" href="${navUrl}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  }
  return btns.join('');
}

// ============================================================================
// 7. 渲染地圖標記
// ============================================================================

function renderMapMarkers(fitBounds) {
  if (!map || !clusterGroup) return;
  clusterGroup.clearLayers();
  markerIndex.clear();

  const bounds = [];
  let pinCount = 0;

  state.filtered.forEach((p) => {
    if ((state.mode === 'site' || state.mode === 'both') && p.site) {
      const m = createProjectMarker(p, 'site', p.site);
      clusterGroup.addLayer(m);
      markerIndex.set(`${p.id}|site`, m);
      bounds.push([p.site.lat, p.site.lng]);
      pinCount++;
    }

    if ((state.mode === 'vendor' || state.mode === 'both') && p.vendorLoc) {
      const m = createProjectMarker(p, 'vendor', p.vendorLoc);
      clusterGroup.addLayer(m);
      markerIndex.set(`${p.id}|vendor`, m);
      bounds.push([p.vendorLoc.lat, p.vendorLoc.lng]);
      pinCount++;
    }
  });

  $('map-count-pill').textContent = String(pinCount);

  if (fitBounds && bounds.length > 0 && !state.userCoords) {
    map.fitBounds(bounds, { padding: [36, 36], maxZoom: 13 });
  }
}

function createProjectMarker(p, pinType, loc) {
  const isSite = pinType === 'site';
  const pinClass = `custom-pin ${isSite ? 'pin-site' : 'pin-vendor'} ${p.isNew ? '' : 'pin-assigned'}`;
  const iconText = isSite ? '案' : '廠';

  const icon = L.divIcon({
    className: '',
    html: `<div class="${pinClass}" style="width:30px;height:30px;">${iconText}</div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
    popupAnchor: [0, -14]
  });

  const distText = state.userCoords
    ? formatDistance(calcDistanceKm(state.userCoords.lat, state.userCoords.lng, loc.lat, loc.lng))
    : '';

  const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${loc.lat},${loc.lng}`;
  const typeTag = isSite
    ? `<span class="badge-prec prec-exact">📍 案場（${escapeHtml(loc.precision || '參考')}）</span>`
    : `<span class="badge-prec prec-vendor">🏭 廠商位置</span>`;

  const territoryTag = p.isNew
    ? `<span class="badge badge-new">NEW</span>`
    : `<span class="badge badge-assigned">${escapeHtml(p.territory)}</span>`;

  const popupHtml = `
    <div>
      <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
        ${typeTag}
        ${territoryTag}
        ${distText ? `<span class="badge badge-dist">${distText}</span>` : ''}
      </div>
      <div class="popup-title">${escapeHtml(p.name)}</div>
      <div class="popup-meta">
        <div><strong>廠商：</strong>${escapeHtml(p.vendor || '—')}</div>
        <div><strong>機關：</strong>${escapeHtml(p.agency || '—')}</div>
        <div><strong>金額：</strong><span class="meta-amount">${escapeHtml(p.amountText || '—')}</span></div>
        <div><strong>日期：</strong>${escapeHtml(p.date)}（${p.ageDays} 天前）</div>
        ${loc.address ? `<div style="font-size:12px;color:#64748b;">📌 ${escapeHtml(loc.address)}</div>` : ''}
      </div>
      <div class="popup-actions">
        <a class="action-btn ${isSite ? 'action-nav-site' : 'action-nav-vendor'}" href="${navUrl}" target="_blank" rel="noopener noreferrer">🧭 ${isSite ? '導航案場' : '導航廠商'}</a>
        ${p.url ? `<a class="action-btn action-pcc" href="${escapeAttr(p.url)}" target="_blank" rel="noopener noreferrer">📄 採購網原文</a>` : ''}
      </div>
    </div>
  `;

  return L.marker([loc.lat, loc.lng], { icon }).bindPopup(popupHtml);
}

function focusProjectOnMap(p) {
  const preferredType = state.mode === 'vendor' ? 'vendor' : 'site';
  const fallbackType = preferredType === 'site' ? 'vendor' : 'site';
  const marker = markerIndex.get(`${p.id}|${preferredType}`) || markerIndex.get(`${p.id}|${fallbackType}`);

  if (!marker) {
    showToast('⚠️ 此筆資料尚無對應座標（請先於試算表執行「補齊近 60 天座標」）');
    return;
  }

  if (window.innerWidth < 960) {
    switchMobileView('map');
  }

  setTimeout(() => {
    clusterGroup.zoomToShowLayer(marker, () => {
      map.panTo(marker.getLatLng());
      marker.openPopup();
    });
  }, 150);
}

// ============================================================================
// 8. 工具函式
// ============================================================================

function formatDistance(km) {
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(1)} km`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, '&#39;');
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}
