import { DEFAULT_CENTER, formatNumber, formatPrice, escapeHtml, showToast } from './config.js';
import { sb, getCurrentUser, fetchMyCrmProfile, checkIsAdmin, fetchSiteConfig, fetchMediaTypes } from './supabase-client.js?v=20261231a';
import { DualMapEngine } from './map-engine.js?v=20261230i';
import { DISTRICT_COORDS, SUB_DISTRICT_COORDS } from './korea-coords.js';
import {
  fetchPhotoIndex,
  getPhotosForItem,
  getDriveImageUrls,
  normalizeComplexKey,
  extractDriveFileId,
  fetchComplexNotesIndex,
  getInstallLocationForItem,
  saveComplexInstallLocation,
  uploadComplexPhotoFiles,
} from './drive-photos.js?v=20261231d';
import { openCrmQuoteModal } from './crm-quote.js?v=20261231a';

const STORAGE_CART_KEY = 'admap_guest_cart_v1';
const STORAGE_RECENT_KEY = 'admap_guest_recent_v1';

// 로컬 번들 시드 파일 매핑 (Supabase 미적재 시 자동 폴백)
const BUNDLED_DATA_FILES = [
  { code: 'mediameet', file: './data/mediameet.json' },
  { code: 'focusmedia', file: './data/focusmedia.json' },
  { code: 'townboard_s', file: './data/townboard_s.json' },
  { code: 'townboard_l', file: './data/townboard_l.json' },
  { code: 'hyundai_ht', file: './data/hyundai_ht.json' },
];

const state = {
  siteConfig: null,
  user: null,
  profile: null,
  isAdmin: false,
  appInitialized: false,
  _initInFlight: false,
  _welcomeShown: false,
  gateMode: 'login',
  mediaTypes: [],
  mediaTypeMap: new Map(),
  allItems: [],           // 전체 메모리 캐시 (클라이언트 초고속 필터링용)
  filteredItems: [],      // 현재 필터/반경 결과
  dataSource: 'supabase', // 'supabase' | 'bundled'
  selectedMediaIds: new Set(),
  selectedBuildingType: '',
  keyword: '',
  focusKeyword: '',       // 방금 검색한 단지명을 리스트 최상단 우선 노출 (지도 마커는 숨기지 않음!)
  _keepFocusOnNextIdle: false,
  radiusM: 0,
  radiusCenter: null,
  boundsOnly: true,       // 기본값 ON: 지도 이동/확대 시 현 지도 내 매체 자동 갱신
  _boundsTimer: null,
  selectMode: false,      // 현 지도 내 매체 다중 선택 모드
  selectedItemIds: new Set(),
  roadviewOpen: false,
  activeDetailItem: null,
  photoIndex: new Map(),  // complex_key -> Google Drive 설치 사진 목록 (엑셀 재업로드해도 유지!)
  notesIndex: new Map(),  // media_code::complex_key -> 설치위치 등 수기 입력 데이터 (엑셀 재업로드해도 유지!)
  cart: [],               // [{ item, months }]
  recent: [],             // [item]
  authMode: 'login',
  engine: null,
};

// ============================================================================
// 루미노미디어 CRM 통합 인증 게이트 & 앱 초기화
// ============================================================================
function setGateMode(mode) {
  state.gateMode = mode;
  const isSignup = mode === 'signup';
  document.getElementById('gate-mode-login').className = `btn btn-sm ${isSignup ? 'btn-outline' : 'btn-primary'}`;
  document.getElementById('gate-mode-signup').className = `btn btn-sm ${isSignup ? 'btn-primary' : 'btn-outline'}`;
  document.getElementById('gate-display-name-wrap').classList.toggle('hidden', !isSignup);
  document.getElementById('gate-signup-note').classList.toggle('hidden', !isSignup);
  document.getElementById('btn-gate-submit').textContent = isSignup ? '가입 승인 요청' : '로그인';
  document.getElementById('gate-password').autocomplete = isSignup ? 'new-password' : 'current-password';
  const msgEl = document.getElementById('gate-msg');
  msgEl.style.display = 'none';
}

function showAuthGateLogin(errText = '') {
  document.body.classList.add('auth-locked');
  document.getElementById('welcome-overlay')?.classList.add('hidden');
  document.getElementById('auth-gate-overlay')?.classList.remove('hidden');
  const loginView = document.getElementById('auth-gate-login-view');
  const pendingView = document.getElementById('auth-gate-pending-view');
  if (loginView) loginView.style.display = 'block';
  if (pendingView) { pendingView.style.display = 'none'; pendingView.classList.add('hidden'); }
  const msgEl = document.getElementById('gate-msg');
  if (msgEl) {
    if (errText) {
      msgEl.textContent = errText;
      msgEl.style.color = 'var(--danger)';
      msgEl.style.display = 'block';
    } else {
      msgEl.style.display = 'none';
    }
  }
}

function showAuthGatePending(profile, user) {
  document.body.classList.add('auth-locked');
  document.getElementById('welcome-overlay')?.classList.add('hidden');
  document.getElementById('auth-gate-overlay')?.classList.remove('hidden');
  const loginView = document.getElementById('auth-gate-login-view');
  const pendingView = document.getElementById('auth-gate-pending-view');
  if (loginView) loginView.style.display = 'none';
  if (pendingView) { pendingView.style.display = 'flex'; pendingView.classList.remove('hidden'); }

  const status = profile?.status || 'pending';
  const isRejected = status === 'rejected';
  const isSuspended = status === 'suspended';
  document.getElementById('gate-pending-badge').textContent = isRejected ? '거절됨' : (isSuspended ? '이용 정지' : '승인 대기');
  document.getElementById('gate-pending-title').textContent = isRejected
    ? '가입 승인이 거절되었습니다'
    : (isSuspended ? '이용이 정지된 계정입니다' : '관리자 승인 대기 중입니다');
  document.getElementById('gate-pending-desc').innerHTML = `계정: <strong>${escapeHtml(user?.email || profile?.email || '')}</strong><br>` +
    (isRejected || isSuspended
      ? '자세한 내용은 루미노미디어 관리자에게 문의해 주세요.'
      : '신규 회원가입 계정은 루미노미디어 CRM <strong>관리자 승인</strong> 완료 후 이용할 수 있습니다.');
}

function lockAppAndRequireAuth(errText = '') {
  state.user = null;
  state.profile = null;
  state.isAdmin = false;
  state.allItems = [];
  state.filteredItems = [];
  state.cart = [];
  state.recent = [];
  state.photoIndex = new Map();
  state.notesIndex = new Map();
  state.selectedItemIds.clear();
  state.selectMode = false;
  document.querySelectorAll('.modal-backdrop.open').forEach(el => el.classList.remove('open'));
  if (state.engine) {
    state.engine.clearSearchMarker?.();
    state.engine.clearRadiusCircle?.();
    state.engine.renderGroupedMarkers?.([]);
  }
  const listEl = document.getElementById('search-results-list');
  if (listEl) listEl.innerHTML = '';
  const cntEl = document.getElementById('result-count-num');
  if (cntEl) cntEl.textContent = '0';
  showAuthGateLogin(errText);
}

function bindAuthGateEvents() {
  document.getElementById('gate-mode-login')?.addEventListener('click', () => setGateMode('login'));
  document.getElementById('gate-mode-signup')?.addEventListener('click', () => setGateMode('signup'));

  document.getElementById('auth-gate-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('gate-email').value.trim();
    const password = document.getElementById('gate-password').value;
    const displayName = document.getElementById('gate-display-name').value.trim();
    const msgEl = document.getElementById('gate-msg');
    const btn = document.getElementById('btn-gate-submit');
    btn.disabled = true;
    msgEl.style.color = 'var(--text-muted)';
    msgEl.textContent = state.gateMode === 'login' ? '루미노미디어 CRM 계정 확인 중…' : '가입 승인 요청 중…';
    msgEl.style.display = 'block';

    try {
      if (state.gateMode === 'login') {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
        await evaluateAuthAndBoot();
      } else {
        const opts = displayName ? { data: { display_name: displayName } } : undefined;
        const { data, error } = await sb.auth.signUp({ email, password, options: opts });
        if (error) throw error;
        if (data.session) {
          showToast('가입 요청 완료! 관리자 승인 후 이용하실 수 있습니다.', 'success', 4500);
          await evaluateAuthAndBoot();
        } else {
          msgEl.style.color = 'var(--success)';
          msgEl.textContent = '가입 요청이 접수되었습니다. 이메일 인증 및 CRM 관리자 승인 완료 후 로그인해 주세요.';
        }
      }
    } catch (err) {
      msgEl.style.color = 'var(--danger)';
      msgEl.textContent = err.message || '로그인에 실패했습니다.';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-gate-refresh-approval')?.addEventListener('click', async () => {
    await evaluateAuthAndBoot();
  });

  document.getElementById('btn-gate-pending-logout')?.addEventListener('click', async () => {
    await sb.auth.signOut();
    lockAppAndRequireAuth();
    showToast('로그아웃되었습니다.');
  });
}

async function evaluateAuthAndBoot() {
  const user = await getCurrentUser();
  if (!user) {
    lockAppAndRequireAuth();
    return;
  }

  const [profile, isAdmin] = await Promise.all([
    fetchMyCrmProfile(user.id),
    checkIsAdmin(),
  ]);

  const approved = Boolean((profile && profile.status === 'approved') || isAdmin);
  if (!approved) {
    state.user = user;
    state.profile = profile;
    state.isAdmin = false;
    showAuthGatePending(profile, user);
    return;
  }

  state.user = user;
  state.profile = profile;
  state.isAdmin = isAdmin;

  // 승인된 CRM 계정: 잠금 해제
  document.getElementById('auth-gate-overlay')?.classList.add('hidden');
  document.body.classList.remove('auth-locked');

  if (!state.appInitialized) {
    await initializeUnlockedApp();
  } else {
    await refreshAuthState();
    await loadUserLists();
    applyFiltersAndRender();
  }
}

async function initializeUnlockedApp() {
  if (state._initInFlight) return;
  state._initInFlight = true;
  try {
    state.siteConfig = await fetchSiteConfig();
    applySiteBranding();

    state.mediaTypes = await fetchMediaTypes(false);
    state.mediaTypeMap.clear();
    state.selectedMediaIds.clear();
    for (const mt of state.mediaTypes) {
      state.mediaTypeMap.set(mt.id, mt);
      state.selectedMediaIds.add(mt.id);
    }

    renderWelcomeBadges();
    renderMediaChips();

    if (!state.engine) {
      state.engine = new DualMapEngine('map-container', 'roadview-container', {
        kakaoJsKey: state.siteConfig.kakaoJsKey,
        defaultLat: state.siteConfig.defaultLat || DEFAULT_CENTER.lat,
        defaultLng: state.siteConfig.defaultLng || DEFAULT_CENTER.lng,
        onMarkerGroupClick: handleMarkerGroupClick,
        onMapClick: handleMapClick,
        onBoundsChange: () => {
          if (!state.boundsOnly) return;
          clearTimeout(state._boundsTimer);
          state._boundsTimer = setTimeout(() => {
            if (state._keepFocusOnNextIdle) {
              state._keepFocusOnNextIdle = false;
            } else {
              state.focusKeyword = '';
            }
            applyFiltersAndRender();
          }, 120);
        },
      });

      const mode = await state.engine.init({
        lat: state.siteConfig.defaultLat || DEFAULT_CENTER.lat,
        lng: state.siteConfig.defaultLng || DEFAULT_CENTER.lng,
        zoom: state.siteConfig.defaultZoom || DEFAULT_CENTER.zoom,
      });
      updateEngineStatusBadge(mode);
    } else {
      state.engine.invalidateSize();
    }

    await refreshAuthState();

    // 매체 데이터, 구글 드라이브 설치 사진, 수기 설치위치 인덱스 병렬 로드
    const [, photoRes, notesIdx] = await Promise.all([
      loadAllMediaItems(),
      fetchPhotoIndex(),
      fetchComplexNotesIndex(),
    ]);
    state.photoIndex = photoRes.index;
    state.notesIndex = notesIdx;
    renderMediaChips();
    await loadUserLists();
    applyFiltersAndRender();

    state.appInitialized = true;
    if (!state._welcomeShown) {
      state._welcomeShown = true;
      document.getElementById('welcome-overlay')?.classList.remove('hidden');
    }
  } catch (err) {
    console.error('초기화 오류:', err);
    showToast(`초기화 오류: ${err?.message || JSON.stringify(err)}`, 'error', 5000);
  } finally {
    state._initInFlight = false;
  }
}

async function bootstrap() {
  bindUIEvents();
  bindAuthGateEvents();

  // 로그인 상태 실시간 동기화 (애드맵 ↔ 루미노미디어 CRM 동일 브라우저 탭 연동)
  sb.auth.onAuthStateChange(async (event) => {
    if (event === 'SIGNED_OUT') {
      lockAppAndRequireAuth();
    } else if (event === 'SIGNED_IN') {
      await evaluateAuthAndBoot();
    }
  });
  window.addEventListener('storage', async (ev) => {
    if (ev.key && ev.key.includes('auth-token')) {
      await evaluateAuthAndBoot();
    }
  });

  await evaluateAuthAndBoot();
}

function applySiteBranding() {
  const name = state.siteConfig?.siteName || '애드맵 (AdMap)';
  const sub = state.siteConfig?.subtitle || '옥외광고 매체 통합 지도';
  const company = state.siteConfig?.companyName || '루미노미디어';
  const phone = state.siteConfig?.contactPhone || '1566-5872';
  document.title = `${name} — ${sub}`;
  document.getElementById('welcome-site-title').textContent = name;
  document.getElementById('panel-site-name').textContent = name;
  document.getElementById('panel-site-sub').textContent = sub;
  const compEl = document.getElementById('footer-company-name');
  if (compEl) compEl.textContent = company;
  const phoneEl = document.getElementById('footer-contact-phone');
  if (phoneEl) {
    phoneEl.textContent = phone;
    phoneEl.href = `tel:${phone.replace(/[^0-9+]/g, '')}`;
  }
}

function updateEngineStatusBadge(mode) {
  const dot = document.getElementById('engine-status-dot');
  const text = document.getElementById('engine-status-text');
  if (mode === 'kakao') {
    dot.className = 'engine-dot';
    text.textContent = '카카오맵 연결됨';
  } else {
    dot.className = 'engine-dot approx';
    text.textContent = '기본 지도 (카카오 키 미설정)';
  }
}

// ============================================================================
// 데이터 로딩 (Supabase DB 우선 + 로컬 번들 9,702건 자동 폴백)
// ============================================================================
async function loadAllMediaItems() {
  if (!state.user || (state.profile?.status !== 'approved' && !state.isAdmin)) {
    state.allItems = [];
    return;
  }
  const listEl = document.getElementById('search-results-list');
  listEl.innerHTML = `<div class="sidebar-empty" style="padding:20px;">매체 데이터를 불러오는 중...</div>`;

  // 1. Supabase에서 건수 확인
  const { count, error } = await sb
    .from('map_media_items')
    .select('id', { count: 'exact', head: true })
    .eq('is_active', true);

  if (!error && count && count > 0) {
    // 페이지네이션으로 Supabase 전체 로드 (1,000건 단위 병렬 요청)
    const pageSize = 1000;
    const pages = Math.ceil(count / pageSize);
    const promises = [];
    for (let p = 0; p < pages; p++) {
      promises.push(
        sb.from('map_media_items')
          .select('id,media_type_id,name,building_type,region_sido,region_sigungu,region_dong,address_road,address_jibun,lat,lng,geocode_status,built_year,households,population,pyeong,floors,device_count,device_detail,unit_price_15s,monthly_price_15s,unit_price_30s,monthly_price_30s,price_unit,price_text,is_premium,install_status,install_status_label,remarks,extra_fields')
          .eq('is_active', true)
          .order('id', { ascending: true })
          .range(p * pageSize, (p + 1) * pageSize - 1)
      );
    }
    const results = await Promise.all(promises);
    const loaded = [];
    for (const r of results) {
      if (r.data) {
        for (const row of r.data) {
          loaded.push(enrichItem(row));
        }
      }
    }
    state.allItems = loaded;
    state.dataSource = 'supabase';
    return;
  }

  // 2. Supabase가 아직 비어있다면 번들된 4개 엑셀 파싱 JSON(9,702건) 즉시 로드
  const codeToType = new Map(state.mediaTypes.map(t => [t.code, t]));
  const bundledLoaded = [];
  let syntheticId = 1;
  await Promise.all(BUNDLED_DATA_FILES.map(async (entry) => {
    const mt = codeToType.get(entry.code);
    if (!mt) return;
    try {
      const res = await fetch(entry.file);
      if (!res.ok) return;
      const arr = await res.json();
      for (const row of arr) {
        bundledLoaded.push(enrichItem({
          ...row,
          id: syntheticId++,
          media_type_id: mt.id,
        }));
      }
    } catch (e) {
      console.warn('번들 데이터 로드 실패:', entry.file, e);
    }
  }));

  state.allItems = bundledLoaded;
  state.dataSource = 'bundled';
}

function enrichItem(row) {
  const mt = state.mediaTypeMap.get(row.media_type_id) || {
    code: 'unknown', name: '매체', marker_color: '#1E3A8A', marker_text: 'A', marker_text_color: '#FFFFFF', price_unit: '월',
  };
  return {
    ...row,
    media_code: mt.code,
    media_name: mt.name,
    marker_color: mt.marker_color,
    marker_text: mt.marker_text,
    marker_text_color: mt.marker_text_color,
    price_unit: ((row.price_unit || mt.price_unit || '월') === '4주' ? '월' : (row.price_unit || mt.price_unit || '월')),
    _searchBlob: `${row.name || ''} ${row.region_sido || ''} ${row.region_sigungu || ''} ${row.region_dong || ''} ${row.address_road || ''} ${row.address_jibun || ''}`.toLowerCase(),
  };
}

// ============================================================================
// UI 렌더링 (웰컴 배지, 매체 필터 칩, 검색 결과)
// ============================================================================
function renderWelcomeBadges() {
  const wrap = document.getElementById('welcome-media-badges');
  wrap.innerHTML = state.mediaTypes.map(mt => `
    <span class="badge" style="background:${mt.marker_color}18;color:${mt.marker_color === '#FACC15' ? '#854d0e' : mt.marker_color};border:1px solid ${mt.marker_color}55;">
      <span class="badge-pin" style="background:${mt.marker_color};color:${mt.marker_text_color};min-width:18px;height:18px;font-size:10px;">${escapeHtml(mt.marker_text)}</span>
      ${escapeHtml(mt.name)}
    </span>
  `).join('');
}

function renderMediaChips(sourceItems = null) {
  const counts = new Map();
  const listForCount = sourceItems || state.allItems;
  for (const it of listForCount) {
    counts.set(it.media_type_id, (counts.get(it.media_type_id) || 0) + 1);
  }
  const container = document.getElementById('media-chips');
  container.innerHTML = state.mediaTypes.map(mt => {
    const active = state.selectedMediaIds.has(mt.id) ? 'active' : '';
    const cnt = counts.get(mt.id) || 0;
    return `
      <button type="button" class="media-chip ${active}" data-mid="${mt.id}">
        <span class="chip-dot" style="background:${mt.marker_color};color:${mt.marker_text_color};">${escapeHtml(mt.marker_text)}</span>
        <span>${escapeHtml(mt.name)}</span>
        <span class="chip-cnt">${formatNumber(cnt)}</span>
      </button>
    `;
  }).join('');

  container.querySelectorAll('.media-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.mid);
      if (state.selectedMediaIds.has(id)) state.selectedMediaIds.delete(id);
      else state.selectedMediaIds.add(id);
      applyFiltersAndRender();
    });
  });
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function applyFiltersAndRender() {
  if (!state.engine) return;
  const kw = state.keyword.trim().toLowerCase();
  const bounds = state.boundsOnly ? state.engine.getBounds() : null;
  const useRadius = state.radiusM > 0 && state.radiusCenter;
  const refCenter = useRadius
    ? state.radiusCenter
    : (bounds ? { lat: bounds.centerLat, lng: bounds.centerLng } : null);

  // 현재 영역(및 건물/키워드/반경 조건) 내 전체 매체 수 (매체 칩 카운트용)
  const inScopeAllMedia = [];
  const filtered = [];

  for (const it of state.allItems) {
    if (state.selectedBuildingType && it.building_type !== state.selectedBuildingType) continue;
    // 현 지도 자동검색 ON일 때는 지도 내 모든 매체를 그대로 노출 (키워드 때문에 주변 단지가 사라지는 현상 방지!)
    if (!state.boundsOnly && kw && !it._searchBlob.includes(kw)) continue;
    if (bounds) {
      if (it.lat < bounds.minLat || it.lat > bounds.maxLat || it.lng < bounds.minLng || it.lng > bounds.maxLng) continue;
    }
    let dist = null;
    if (useRadius) {
      dist = haversineMeters(state.radiusCenter.lat, state.radiusCenter.lng, it.lat, it.lng);
      if (dist > state.radiusM) continue;
    } else if (refCenter) {
      dist = haversineMeters(refCenter.lat, refCenter.lng, it.lat, it.lng);
    }

    inScopeAllMedia.push(it);
    if (!state.selectedMediaIds.has(it.media_type_id)) continue;
    filtered.push(dist !== null ? { ...it, _dist: Math.round(dist) } : it);
  }

  const fk = state.focusKeyword.trim().toLowerCase();
  if (refCenter) {
    filtered.sort((a, b) => {
      if (fk) {
        const aHit = (a.name || '').toLowerCase().includes(fk) ? 0 : 1;
        const bHit = (b.name || '').toLowerCase().includes(fk) ? 0 : 1;
        if (aHit !== bHit) return aHit - bHit;
      }
      return (a._dist ?? 999999) - (b._dist ?? 999999);
    });
  }

  if (useRadius) {
    state.engine.setRadiusCircle(state.radiusCenter.lat, state.radiusCenter.lng, state.radiusM);
  } else {
    state.engine.clearRadiusCircle();
  }

  state.filteredItems = filtered;

  const labelEl = document.getElementById('result-count-label');
  if (labelEl) {
    labelEl.textContent = useRadius ? '반경 내 매체' : (state.boundsOnly ? '현 지도 내 매체' : '전국 검색 결과');
  }
  document.getElementById('result-count-num').textContent = formatNumber(filtered.length);

  renderMediaChips(inScopeAllMedia);
  state.engine.renderGroupedMarkers(filtered);
  renderSearchResultList(filtered);
}

function updateBulkSelectUI() {
  const bar = document.getElementById('bulk-select-bar');
  const toggleBtn = document.getElementById('btn-toggle-select-mode');
  const cntEl = document.getElementById('bulk-selected-count');
  const addBtn = document.getElementById('btn-bulk-add-cart');
  const chkAll = document.getElementById('chk-select-all-visible');

  if (bar) bar.classList.toggle('hidden', !state.selectMode);
  if (toggleBtn) {
    toggleBtn.textContent = state.selectMode ? '✕ 선택취소' : '☑ 선택하기';
    toggleBtn.className = state.selectMode ? 'btn btn-primary btn-xs' : 'btn btn-outline btn-xs';
  }
  const visibleSlice = state.filteredItems.slice(0, 120);
  const selectedInView = visibleSlice.filter(it => state.selectedItemIds.has(it.id));
  const totalSelected = state.selectedItemIds.size;

  if (cntEl) cntEl.textContent = formatNumber(totalSelected);
  if (addBtn) {
    addBtn.disabled = totalSelected === 0;
    addBtn.textContent = totalSelected > 0 ? `🛒 ${formatNumber(totalSelected)}건 담기` : '🛒 장바구니 담기';
  }
  if (chkAll) {
    chkAll.checked = visibleSlice.length > 0 && selectedInView.length === visibleSlice.length;
    chkAll.indeterminate = selectedInView.length > 0 && selectedInView.length < visibleSlice.length;
  }
}

function renderSearchResultList(items) {
  const listEl = document.getElementById('search-results-list');
  if (!items.length) {
    listEl.innerHTML = `<div class="sidebar-empty" style="padding:20px;">조건에 맞는 매체가 없습니다.<br>검색어나 반경을 넓혀 보세요.</div>`;
    updateBulkSelectUI();
    return;
  }
  const limit = state.selectMode ? 120 : 60;
  const slice = items.slice(0, limit);
  const cartIdSet = new Set(state.cart.map(c => c.item.id));

  listEl.innerHTML = slice.map(it => {
    const priceStr = it.price_text
      ? '옵션별 단가 (상세 확인)'
      : (it.monthly_price_15s ? formatPrice(it.monthly_price_15s, it.price_unit) : '단가 문의');
    const schedBadge = it.install_status_label
      ? `<span class="badge badge-scheduled">${escapeHtml(it.install_status_label)}</span>`
      : '';
    const photoCnt = getPhotosForItem(state.photoIndex, it).length;
    const photoBadge = photoCnt > 0 ? `<span class="badge badge-photo">📷 ${photoCnt}</span>` : '';
    const inCartBadge = cartIdSet.has(it.id) ? `<span class="badge badge-success" style="font-size:10px;padding:1px 5px;">담김</span>` : '';
    const distStr = it._dist !== undefined ? ` · ${it._dist >= 1000 ? `${(it._dist / 1000).toFixed(1)}km` : `${it._dist}m`}` : '';
    const isChecked = state.selectMode && state.selectedItemIds.has(it.id);

    const checkboxHtml = state.selectMode
      ? `<input type="checkbox" class="sri-checkbox" data-chk-id="${it.id}" ${isChecked ? 'checked' : ''} />`
      : '';
    const detailBtnHtml = state.selectMode
      ? `<button type="button" class="sri-detail-btn" data-peek-id="${it.id}">상세</button>`
      : '';

    return `
      <div class="search-result-item ${isChecked ? 'selected' : ''}" data-id="${it.id}">
        ${checkboxHtml}
        <span class="badge-pin" style="background:${it.marker_color};color:${it.marker_text_color};">${escapeHtml(it.marker_text)}</span>
        <div class="sri-main">
          <div class="sri-name">
            <span>${escapeHtml(it.name)}</span>
            ${schedBadge} ${photoBadge} ${inCartBadge}
          </div>
          <div class="sri-addr">${escapeHtml(it.address_road || it.address_jibun || `${it.region_sido || ''} ${it.region_sigungu || ''}`)}${distStr}</div>
          <div class="sri-meta">${escapeHtml(it.media_name)} · ${escapeHtml(priceStr)}</div>
        </div>
        ${detailBtnHtml}
      </div>
    `;
  }).join('') + (items.length > limit ? `<div class="text-sm text-muted" style="text-align:center;padding:8px;">상위 ${limit}건 표시 중 (전체 ${formatNumber(items.length)}건은 지도를 확대해 확인)</div>` : '');

  listEl.querySelectorAll('.search-result-item').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-peek-id]')) return;
      const id = Number(el.dataset.id);
      if (state.selectMode) {
        if (state.selectedItemIds.has(id)) state.selectedItemIds.delete(id);
        else state.selectedItemIds.add(id);
        const nowChecked = state.selectedItemIds.has(id);
        el.classList.toggle('selected', nowChecked);
        const cb = el.querySelector('.sri-checkbox');
        if (cb) cb.checked = nowChecked;
        updateBulkSelectUI();
        return;
      }
      const found = state.filteredItems.find(x => x.id === id) || state.allItems.find(x => x.id === id);
      if (found) {
        state.engine.setCenter(found.lat, found.lng, 16);
        openDetailModal(found);
      }
    });
  });

  listEl.querySelectorAll('[data-peek-id]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.peekId);
      const found = state.filteredItems.find(x => x.id === id) || state.allItems.find(x => x.id === id);
      if (found) {
        state.engine.setCenter(found.lat, found.lng, 16);
        openDetailModal(found);
      }
    });
  });

  updateBulkSelectUI();
}

// ============================================================================
// 키워드 / 지역 검색 이동
// ============================================================================
function getMedianCoord(items) {
  const lats = items.map(i => Number(i.lat)).filter(Number.isFinite).sort((a, b) => a - b);
  const lngs = items.map(i => Number(i.lng)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!lats.length) return null;
  const mid = Math.floor(lats.length / 2);
  return { lat: lats[mid], lng: lngs[mid] };
}

async function executeKeywordSearch(rawKw) {
  const kw = rawKw.trim();
  state.keyword = kw;
  state.focusKeyword = '';
  document.getElementById('search-keyword').value = kw;

  if (!kw) {
    state.engine.clearSearchMarker();
    applyFiltersAndRender();
    return;
  }

  const moveAndShowAll = (lat, lng, zoom, focusKw = '', pinLabel = '') => {
    state.keyword = ''; // 현 지도 내 모든 매체를 빠짐없이 노출!
    state.focusKeyword = focusKw;
    state._keepFocusOnNextIdle = Boolean(focusKw);
    state.engine.setCenter(lat, lng, zoom);
    state.engine.setSearchMarker(lat, lng, pinLabel || kw);
    if (state.radiusM > 0) state.radiusCenter = { lat, lng };
    applyFiltersAndRender();
    setTimeout(() => applyFiltersAndRender(), 180);
  };

  const kwLower = kw.toLowerCase();
  const baseKw = kw.replace(/(시|군|구|동|읍|면)$/, '');

  // 0. 지하철역·터미널·학교·병원·공원·시장·도로명·지번 주소 등 장소성 키워드는 카카오 장소/주소 검색 최우선!
  const isPlaceLike = /(역|터미널|공항|대학교|대학|초교|초등학교|중학교|고등학교|병원|구청|시청|군청|공원|시장|IC|JC|로\s*\d+(-\d+)?|길\s*\d+(-\d+)?|(동|읍|면|리)\s*\d+(-\d+)?)$/i.test(kw);
  if (isPlaceLike) {
    const kakaoPlace = await state.engine.searchPlace(kw);
    if (kakaoPlace) {
      moveAndShowAll(kakaoPlace.lat, kakaoPlace.lng, 14);
      return;
    }
  }

  // 1. 시/군/구 단위 검색: 실제 매체 단지들의 밀집 중심(중앙값)으로 이동 (산간/외곽 시청 0건 방지)
  const sigunguMatches = state.allItems.filter(it => {
    const sg = (it.region_sigungu || '').trim();
    if (!sg) return false;
    return sg === kw || (kw.length >= 2 && (sg.startsWith(kw) || (baseKw.length >= 2 && sg.startsWith(baseKw) && /(시|군|구)$/.test(kw))));
  });
  if (sigunguMatches.length >= 3 && (/(시|군|구)$/.test(kw) || sigunguMatches.some(it => it.region_sigungu === `${kw}시` || it.region_sigungu === `${kw}구`))) {
    const center = getMedianCoord(sigunguMatches);
    if (center) {
      moveAndShowAll(center.lat, center.lng, /(구)$/.test(kw) ? 13 : 12);
      return;
    }
  }

  // 2. 동/읍/면 단위 검색: 실제 해당 동 매체들의 밀집 중심(중앙값)으로 이동
  if (/(동|읍|면)$/.test(kw)) {
    const dongMatches = state.allItems.filter(it =>
      (it.region_dong && it.region_dong.includes(kw)) ||
      (it.address_road && it.address_road.includes(kw)) ||
      (it.address_jibun && it.address_jibun.includes(kw))
    );
    if (dongMatches.length > 0) {
      const center = getMedianCoord(dongMatches);
      if (center) {
        moveAndShowAll(center.lat, center.lng, 13);
        return;
      }
    }
  }

  // 3. 신도시·주요 생활권 사전 매칭 (송도, 배곧, 동탄, 청라, 위례, 판교 등)
  for (const [key, coords] of Object.entries(SUB_DISTRICT_COORDS)) {
    if (kw === key || (kw.length >= 2 && key === `${kw}동`)) {
      const subMatches = state.allItems.filter(it => it._searchBlob.includes(kwLower));
      const center = subMatches.length >= 2 ? getMedianCoord(subMatches) : { lat: coords[0], lng: coords[1] };
      moveAndShowAll(center.lat, center.lng, 13);
      return;
    }
  }

  // 4. 특정 단지명 직접 일치 검색 → 가장 정확한 단지를 정중앙으로 이동하되 주변 매체도 함께 노출 + 검색 단지를 목록 최상단 표시
  const kwCompact = kwLower.replace(/\s+/g, '');
  const nameMatches = state.allItems
    .filter(it => {
      const n = (it.name || '').toLowerCase();
      return n.includes(kwLower) || n.replace(/\s+/g, '').includes(kwCompact);
    })
    .sort((a, b) => {
      const an = (a.name || '').toLowerCase().replace(/\s+/g, '');
      const bn = (b.name || '').toLowerCase().replace(/\s+/g, '');
      const aExact = an === kwCompact ? 0 : (an.startsWith(kwCompact) ? 1 : 2);
      const bExact = bn === kwCompact ? 0 : (bn.startsWith(kwCompact) ? 1 : 2);
      if (aExact !== bExact) return aExact - bExact;
      return an.length - bn.length;
    });
  if (nameMatches.length > 0) {
    const target = nameMatches[0];
    moveAndShowAll(target.lat, target.lng, nameMatches.length > 10 ? 13 : 15, kw);
    return;
  }

  // 5. 그 외 모든 키워드(장소/주소/상권명 등) → 카카오 장소/주소 검색으로 이동 후 주변 매체 전체 노출
  const kakaoPlace = await state.engine.searchPlace(kw);
  if (kakaoPlace) {
    const targetZoom = /(동|읍|면|구|시)$/.test(kw) ? 13 : 14;
    moveAndShowAll(kakaoPlace.lat, kakaoPlace.lng, targetZoom);
    return;
  }

  // 6. 주소/비고 부분 일치 폴백
  const addrMatch = state.allItems.find(it => it._searchBlob.includes(kwLower));
  if (addrMatch) {
    moveAndShowAll(addrMatch.lat, addrMatch.lng, 14, kw);
    return;
  }

  // 7. 시/군/구 폴백 사전
  for (const [key, coords] of Object.entries(DISTRICT_COORDS)) {
    if (!key.includes('_') && (kw === key || kw.includes(key))) {
      moveAndShowAll(coords[0], coords[1], 12);
      return;
    }
  }

  applyFiltersAndRender();
  showToast(`"${kw}" 위치를 찾을 수 없습니다.`, 'warning');
}

// ============================================================================
// 마커 클릭 → 단일 상세 / 다중 중복 매체 선택 모달
// ============================================================================
function handleMarkerGroupClick(group) {
  if (group.items.length === 1) {
    openDetailModal(group.items[0]);
    return;
  }
  const titleEl = document.getElementById('overlap-modal-title');
  const bodyEl = document.getElementById('overlap-modal-body');
  titleEl.textContent = `이 위치의 매체 (${group.items.length}건)`;

  bodyEl.innerHTML = group.items.map(it => {
    const priceStr = it.price_text
      ? '옵션별 단가'
      : (it.monthly_price_15s ? formatPrice(it.monthly_price_15s, it.price_unit) : '문의');
    const sched = it.install_status_label ? `<span class="badge badge-scheduled">${escapeHtml(it.install_status_label)}</span>` : '';
    return `
      <div class="overlap-item" data-id="${it.id}">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <span class="badge-pin" style="background:${it.marker_color};color:${it.marker_text_color};">${escapeHtml(it.marker_text)}</span>
          <div style="min-width:0;">
            <div style="font-weight:700;font-size:14px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${escapeHtml(it.name)} ${sched}
            </div>
            <div class="text-sm text-muted">${escapeHtml(it.media_name)} · ${escapeHtml(it.building_type || '기타')} · ${escapeHtml(it.address_road || it.address_jibun || '')}</div>
          </div>
        </div>
        <div style="text-align:right;flex-shrink:0;">
          <div style="font-weight:800;color:var(--primary);font-size:13.5px;">${escapeHtml(priceStr)}</div>
          <span class="text-sm text-muted">상세보기 →</span>
        </div>
      </div>
    `;
  }).join('');

  bodyEl.querySelectorAll('.overlap-item').forEach(el => {
    el.addEventListener('click', () => {
      const id = Number(el.dataset.id);
      const found = group.items.find(x => x.id === id);
      closeModal('overlap-modal');
      if (found) openDetailModal(found);
    });
  });

  openModal('overlap-modal');
}

function handleMapClick({ lat, lng }) {
  if (state.roadviewOpen) {
    state.engine.openRoadviewAt(lat, lng, '선택한 위치');
  }
  if (state.radiusM > 0) {
    state.radiusCenter = { lat, lng };
    applyFiltersAndRender();
    showToast(`반경 ${state.radiusM >= 1000 ? `${state.radiusM / 1000}km` : `${state.radiusM}m`} 중심이 이동되었습니다.`);
  }
}

// ============================================================================
// 매체 상세 모달 (각 매체별 노출/미노출 확정 규칙 100% 반영!)
// ============================================================================
function openDetailModal(item) {
  state.activeDetailItem = item;
  recordRecentView(item);

  const titleEl = document.getElementById('detail-modal-title');
  const bodyEl = document.getElementById('detail-modal-body');

  const schedBadge = item.install_status_label
    ? `<span class="badge badge-scheduled">${escapeHtml(item.install_status_label)}</span>`
    : '';
  const premBadge = item.is_premium
    ? `<span class="badge badge-premium">PREMIUM</span>`
    : '';

  titleEl.innerHTML = `
    <span class="badge-pin" style="background:${item.marker_color};color:${item.marker_text_color};">${escapeHtml(item.marker_text)}</span>
    <span>${escapeHtml(item.name)}</span>
    ${schedBadge} ${premBadge}
  `;

  // 상세 스펙 카드 구성 (포커스미디어: SFDC ID/판매수량/비판매수량 숨김, 미디어믿/타운보드: 만첨/구좌 숨김, 현대HT: J열 정책 숨김)
  const specs = [
    { label: '매체사', value: item.media_name },
    { label: '건물 유형', value: item.building_type || '-' },
    { label: '지역', value: [item.region_sido, item.region_sigungu, item.region_dong].filter(Boolean).join(' ') || '-' },
    { label: '도로명 주소', value: item.address_road || '-' },
  ];
  if (item.address_jibun) specs.push({ label: '지번 주소', value: item.address_jibun });
  if (item.households) specs.push({ label: '세대수', value: `${formatNumber(item.households)}세대` });
  if (item.population) specs.push({ label: '거주 인구수', value: `${formatNumber(item.population)}명` });
  if (item.pyeong) specs.push({ label: '평형', value: item.pyeong });
  if (item.floors) specs.push({ label: '건물 층수', value: `${item.floors}층` });
  if (item.built_year) specs.push({ label: '준공/입주년도', value: `${item.built_year}년` });

  // 설치대수 (포커스미디어 판매수량 포함)
  if (item.device_count !== null && item.device_count !== undefined) {
    let devText = `${formatNumber(item.device_count)}대`;
    if (item.device_detail?.inside !== undefined || item.device_detail?.lobby !== undefined) {
      devText += ` (내부 ${formatNumber(item.device_detail.inside || 0)} / 대기공간 ${formatNumber(item.device_detail.lobby || 0)})`;
    }
    specs.push({ label: '설치대수', value: devText });
  }
  if (item.device_detail?.video_guide) {
    specs.push({ label: '영상 제작 가이드', value: item.device_detail.video_guide });
  }
  if (item.device_detail?.dong_list) {
    specs.push({ label: '설치 동 명칭', value: item.device_detail.dong_list });
  }

  // 현대HT 전자게시판 설치위치 (수기 입력 영구 보관 — 엑셀 재업로드해도 유지!)
  const customInstallLoc = getInstallLocationForItem(state.notesIndex, item);
  if (item.media_code === 'hyundai_ht' || customInstallLoc) {
    specs.push({ label: '설치위치', value: customInstallLoc || '미입력' });
  }

  // 추후 등록된 신규 매체의 추가 컬럼(extra_fields) 자동 표시
  if (item.extra_fields && typeof item.extra_fields === 'object') {
    for (const [k, v] of Object.entries(item.extra_fields)) {
      if (v !== null && v !== undefined && v !== '') {
        specs.push({ label: k, value: String(v) });
      }
    }
  }

  // 단가 영역
  let priceHtml = '';
  if (item.price_text) {
    priceHtml = `
      <div class="price-box">
        <div class="spec-label">광고료 안내 (${escapeHtml(item.price_unit)} 기준 · VAT 별도)</div>
        <div class="price-multiline">${escapeHtml(item.price_text)}</div>
      </div>
    `;
  } else {
    const u15 = item.unit_price_15s ? `대당 ${formatNumber(item.unit_price_15s)}원` : '';
    const m15 = item.monthly_price_15s ? formatPrice(item.monthly_price_15s, item.price_unit) : '단가 문의';
    const m30Html = item.monthly_price_30s
      ? `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed #bfdbfe;font-size:13.5px;">
           <strong>30초 광고료:</strong> ${formatPrice(item.monthly_price_30s, item.price_unit)}
           ${item.unit_price_30s ? `<span class="text-muted">(대당 ${formatNumber(item.unit_price_30s)}원)</span>` : ''}
         </div>`
      : '';
    priceHtml = `
      <div class="price-box">
        <div class="spec-label">15초 기준 광고료 (${escapeHtml(item.price_unit)} · VAT 별도)</div>
        <div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <span class="price-main-val">${escapeHtml(m15)}</span>
          ${u15 ? `<span class="text-sm text-muted">${escapeHtml(u15)}</span>` : ''}
        </div>
        ${m30Html}
      </div>
    `;
  }

  const remarksHtml = item.remarks
    ? `<div style="margin-top:12px;padding:11px 13px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;font-size:13px;color:#92400e;white-space:pre-line;"><strong>비고 / 유의사항:</strong>\n${escapeHtml(item.remarks)}</div>`
    : '';

  const coordNote = item.geocode_status !== 'exact'
    ? `<div class="text-sm text-muted" style="margin-top:10px;">* 현재 위치 핀은 행정구역 기반 추정 좌표입니다. 관리자에서 카카오 정밀 좌표 변환을 실행하면 건물 정확한 위치로 표시됩니다.</div>`
    : '';

  const photos = getPhotosForItem(state.photoIndex, item);
  const photoSectionHtml = buildDetailPhotoSection(item, photos);

  // 현대HT 전자게시판 설치위치 직접 입력 박스 (관리자 로그인 시 바로 입력, 미로그인 시 원클릭 로그인 안내)
  let htInstallLocBoxHtml = '';
  if (item.media_code === 'hyundai_ht') {
    if (state.isAdmin) {
      htInstallLocBoxHtml = `
        <div style="margin-top:12px;padding:12px 14px;background:#fefce8;border:1.5px solid #fde047;border-radius:10px;">
          <div style="font-size:12.5px;font-weight:800;color:#854d0e;margin-bottom:6px;">
            📍 현대HT 설치위치 직접 입력 <span style="font-weight:500;font-size:11.5px;">(추후 엑셀 업데이트 시에도 자동 유지)</span>
          </div>
          <div style="display:flex;gap:6px;">
            <input type="text" id="detail-ht-install-loc" class="input input-sm" value="${escapeHtml(customInstallLoc)}" placeholder="예: 엘리베이터 내부 매립형 / 각 동 1층 로비 게시판" />
            <button type="button" class="btn btn-primary btn-sm" id="btn-save-ht-install-loc">저장</button>
          </div>
        </div>
      `;
    } else {
      htInstallLocBoxHtml = `
        <div style="margin-top:12px;padding:11px 14px;background:#fefce8;border:1px dashed #eab308;border-radius:10px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <span style="font-size:12.5px;color:#854d0e;font-weight:600;">📍 현대HT 설치위치는 관리자 로그인 후 바로 입력·저장할 수 있습니다.</span>
          <button type="button" class="btn btn-primary btn-xs" id="btn-ht-login-to-edit">🔑 관리자 로그인</button>
        </div>
      `;
    }
  }

  bodyEl.innerHTML = `
    ${photoSectionHtml}
    <div class="detail-spec-grid">
      ${specs.map(s => `
        <div class="spec-item">
          <div class="spec-label">${escapeHtml(s.label)}</div>
          <div class="spec-value">${escapeHtml(s.value)}</div>
        </div>
      `).join('')}
    </div>
    ${htInstallLocBoxHtml}
    ${priceHtml}
    ${remarksHtml}
    ${coordNote}
  `;

  bindDetailPhotoEvents(item, photos);

  // 현대HT 미로그인 시 원클릭 관리자 로그인 버튼
  document.getElementById('btn-ht-login-to-edit')?.addEventListener('click', () => {
    setAuthMode('login');
    const emailInput = document.getElementById('auth-email');
    if (emailInput && !emailInput.value) emailInput.value = 'cheol7272@gmail.com';
    openModal('auth-modal');
  });

  // 현대HT 설치위치 직접 저장 이벤트
  const saveLocBtn = document.getElementById('btn-save-ht-install-loc');
  if (saveLocBtn) {
    const doSaveLoc = async () => {
      const val = document.getElementById('detail-ht-install-loc').value.trim();
      saveLocBtn.disabled = true;
      try {
        const saved = await saveComplexInstallLocation({
          mediaCode: item.media_code,
          complexName: item.name,
          installLocation: val,
          user: state.user,
        });
        state.notesIndex.set(`${saved.media_code}::${saved.complex_key}`, saved);
        showToast('설치위치가 저장되었습니다! (엑셀 업데이트 시에도 유지됩니다)', 'success');
        openDetailModal(item);
      } catch (err) {
        showToast(`저장 오류: ${err.message}`, 'error');
      } finally {
        saveLocBtn.disabled = false;
      }
    };
    saveLocBtn.addEventListener('click', doSaveLoc);
    document.getElementById('detail-ht-install-loc')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSaveLoc(); }
    });
  }

  const inCart = state.cart.some(c => c.item.id === item.id);
  const cartBtn = document.getElementById('btn-detail-add-cart');
  cartBtn.textContent = inCart ? '✓ 이미 장바구니에 담김' : '🛒 장바구니 담기';
  cartBtn.disabled = inCart;

  openModal('detail-modal');
}

function buildDetailPhotoSection(item, photos) {
  // 로그인한 모든 승인 계정이 현장 사진 등록 가능 (로컬 업로드 시 관리자 구글 드라이브로 중앙 저장 → 전 계정 공유)
  const canAddPhoto = Boolean(state.user && (state.profile?.status === 'approved' || state.isAdmin));
  const addBtn = canAddPhoto
    ? `<button type="button" class="btn btn-outline btn-xs" id="btn-toggle-quick-photo">+ 현장 사진 추가</button>`
    : '';
  const crmConnectLink = state.isAdmin
    ? `<a href="https://cheol7272.github.io/adflow-crm/#settings" target="_blank" rel="noopener" style="font-size:11px;color:#2563eb;text-decoration:underline;">관리자 드라이브 연결 ↗</a>`
    : `<span style="font-size:11px;color:#1e40af;">관리자 드라이브 자동 저장</span>`;
  const quickFormHtml = canAddPhoto ? `
    <div class="quick-photo-form hidden" id="quick-photo-form">
      <div style="font-size:12.5px;font-weight:700;color:#1e3a8a;">📸 현장 사진 등록 (전 계정 공유 · 엑셀 갱신 시 유지)</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <input type="text" id="qp-caption" class="input input-sm" style="flex:1;min-width:140px;" placeholder="사진 설명 (예: 101동 엘리베이터 내부)" />
        <select id="qp-scope" class="select select-sm" style="width:165px;">
          <option value="media">${escapeHtml(item.media_name)} 전용</option>
          <option value="common">이 단지 모든 매체 공통</option>
        </select>
      </div>
      <!-- 방식 1: 로컬 파일 직접 업로드 (개인 계정에서도 관리자 구글 드라이브로 저장) -->
      <div style="padding:9px 10px;background:#eff6ff;border:1px dashed #60a5fa;border-radius:8px;display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <span style="font-size:12px;font-weight:700;color:#1e40af;">📤 내 PC/폰에서 직접 업로드 (관리자 구글 드라이브 저장)</span>
          ${crmConnectLink}
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
          <input type="file" id="qp-files" accept="image/*" multiple style="flex:1;min-width:180px;font-size:12px;" />
          <button type="button" class="btn btn-primary btn-sm" id="btn-qp-upload">업로드</button>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:#166534;">
          <label style="display:inline-flex;align-items:center;gap:4px;font-weight:700;cursor:pointer;">
            <input type="checkbox" id="qp-opt-resize" checked /> ✨ 가로 1920px·품질 최적화
          </label>
          <label style="display:inline-flex;align-items:center;gap:4px;font-weight:700;cursor:pointer;">
            <input type="checkbox" id="qp-opt-enhance" checked /> ☀️ 밝기 자동 보정
          </label>
        </div>
        <div id="qp-upload-status" class="text-sm" style="display:none;color:#1e3a8a;font-size:11.5px;"></div>
      </div>
      <!-- 방식 2: 구글 드라이브 공유 링크 등록 (전 계정 공유) -->
      <div style="display:flex;flex-direction:column;gap:4px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <input type="text" id="qp-url" class="input input-sm" style="flex:1;" placeholder="또는 구글 드라이브 공유 링크 / 파일 ID 붙여넣기" />
          <button type="button" class="btn btn-outline btn-sm" id="btn-qp-save">링크 저장</button>
        </div>
        <div class="text-sm text-muted" style="font-size:11px;">※ 드라이브 링크는 「링크가 있는 모든 사용자 - 뷰어」로 공유해야 로그인한 모든 계정에 보입니다.</div>
      </div>
    </div>
  ` : '';

  if (!photos.length) {
    return `
      <div class="photo-empty-bar">
        <span>📷 등록된 현장 사진이 없습니다.</span>
        ${addBtn}
      </div>
      ${quickFormHtml}
    `;
  }

  const first = photos[0];
  const urls = getDriveImageUrls(first.drive_file_id);
  const firstUploader = first.uploaded_by_email ? ` · 등록: ${escapeHtml(first.uploaded_by_email)}` : '';
  const navHtml = photos.length > 1
    ? `<button type="button" class="photo-nav-btn prev" id="btn-photo-prev">‹</button>
       <button type="button" class="photo-nav-btn next" id="btn-photo-next">›</button>`
    : '';
  const thumbsHtml = photos.length > 1
    ? `<div class="photo-thumbs" id="detail-photo-thumbs">
        ${photos.map((p, idx) => {
          const u = getDriveImageUrls(p.drive_file_id);
          return `<div class="photo-thumb ${idx === 0 ? 'active' : ''}" data-pidx="${idx}">
            <img src="${u.thumb}" alt="설치사진 ${idx + 1}" loading="lazy" />
          </div>`;
        }).join('')}
       </div>`
    : '';

  return `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
      <span class="text-sm font-bold" style="color:var(--text-secondary);">📷 현장 사진 (${photos.length}장 · 전체 계정 공유)</span>
      ${addBtn}
    </div>
    ${quickFormHtml}
    <div class="photo-gallery" id="detail-photo-gallery">
      <div class="photo-stage" id="detail-photo-stage">
        <img id="detail-photo-main" src="${urls.full}" data-fallback="${urls.fallback}" data-view="${urls.viewUrl}" alt="${escapeHtml(first.caption || item.name)}" />
        ${navHtml}
      </div>
      <div class="photo-caption-bar">
        <span id="detail-photo-caption">${escapeHtml(first.caption || `${item.name} 현장 사진`)}${photos.length > 1 ? ` (1 / ${photos.length})` : ''}${firstUploader}</span>
        <a id="detail-photo-orig-link" href="${urls.viewUrl}" target="_blank" rel="noopener">구글 드라이브 원본 ↗</a>
      </div>
      ${thumbsHtml}
    </div>
  `;
}

function bindDetailPhotoEvents(item, photos) {
  let curIdx = 0;
  const attachImgFallback = (imgEl, viewUrl, fallbackUrl) => {
    if (!imgEl) return;
    let triedFallback = false;
    imgEl.onerror = () => {
      if (!triedFallback && fallbackUrl) {
        triedFallback = true;
        imgEl.src = fallbackUrl;
      } else {
        const stage = document.getElementById('detail-photo-stage');
        if (stage) {
          stage.innerHTML = `<div class="photo-fallback-box">구글 드라이브 이미지를 직접 불러올 수 없습니다.<br><small>드라이브 파일 공유 설정을 <strong>「링크가 있는 모든 사용자 - 뷰어」</strong>로 변경해 주세요.</small><br><a href="${viewUrl}" target="_blank" rel="noopener" class="btn btn-primary btn-xs" style="margin-top:8px;">구글 드라이브에서 열기 ↗</a></div>`;
        }
      }
    };
    imgEl.onclick = () => window.open(viewUrl, '_blank', 'noopener');
  };

  const renderPhotoAt = (idx) => {
    if (!photos.length) return;
    curIdx = (idx + photos.length) % photos.length;
    const p = photos[curIdx];
    const u = getDriveImageUrls(p.drive_file_id);
    const stage = document.getElementById('detail-photo-stage');
    let img = document.getElementById('detail-photo-main');
    if (!img && stage) {
      stage.innerHTML = `<img id="detail-photo-main" alt="" />` + (photos.length > 1 ? `<button type="button" class="photo-nav-btn prev" id="btn-photo-prev">‹</button><button type="button" class="photo-nav-btn next" id="btn-photo-next">›</button>` : '');
      img = document.getElementById('detail-photo-main');
      document.getElementById('btn-photo-prev')?.addEventListener('click', () => renderPhotoAt(curIdx - 1));
      document.getElementById('btn-photo-next')?.addEventListener('click', () => renderPhotoAt(curIdx + 1));
    }
    if (img) {
      img.src = u.full;
      img.alt = p.caption || item.name;
      attachImgFallback(img, u.viewUrl, u.fallback);
    }
    const cap = document.getElementById('detail-photo-caption');
    const uploaderTxt = p.uploaded_by_email ? ` · 등록: ${p.uploaded_by_email}` : '';
    if (cap) cap.textContent = `${p.caption || `${item.name} 현장 사진`}${photos.length > 1 ? ` (${curIdx + 1} / ${photos.length})` : ''}${uploaderTxt}`;
    const orig = document.getElementById('detail-photo-orig-link');
    if (orig) orig.href = u.viewUrl;
    document.querySelectorAll('#detail-photo-thumbs .photo-thumb').forEach((t, i) => t.classList.toggle('active', i === curIdx));
  };

  if (photos.length) {
    const firstUrls = getDriveImageUrls(photos[0].drive_file_id);
    attachImgFallback(document.getElementById('detail-photo-main'), firstUrls.viewUrl, firstUrls.fallback);
    document.getElementById('btn-photo-prev')?.addEventListener('click', () => renderPhotoAt(curIdx - 1));
    document.getElementById('btn-photo-next')?.addEventListener('click', () => renderPhotoAt(curIdx + 1));
    document.querySelectorAll('#detail-photo-thumbs .photo-thumb').forEach(el => {
      el.addEventListener('click', () => renderPhotoAt(Number(el.dataset.pidx)));
    });
  }

  // 관리자 전용 빠른 사진 추가 (직접 파일 업로드 → 구글 드라이브 저장)
  document.getElementById('btn-toggle-quick-photo')?.addEventListener('click', () => {
    document.getElementById('quick-photo-form')?.classList.toggle('hidden');
  });
  document.getElementById('btn-qp-upload')?.addEventListener('click', async (e) => {
    const filesInput = document.getElementById('qp-files');
    const files = filesInput?.files;
    if (!files || !files.length) {
      showToast('업로드할 사진 파일을 먼저 선택해 주세요.', 'warning');
      return;
    }
    const caption = document.getElementById('qp-caption').value.trim() || null;
    const scope = document.getElementById('qp-scope').value;
    const btn = e.currentTarget;
    const statusEl = document.getElementById('qp-upload-status');
    btn.disabled = true;
    statusEl.style.display = 'block';
    statusEl.textContent = '구글 드라이브 연결 확인 중...';
    const optimize = document.getElementById('qp-opt-resize')?.checked !== false;
    const autoEnhance = document.getElementById('qp-opt-enhance')?.checked !== false;
    try {
      const { inserted, stats } = await uploadComplexPhotoFiles({
        files,
        complexName: item.name,
        mediaCode: scope === 'media' ? item.media_code : null,
        externalKey: item.external_key || null,
        caption,
        user: state.user,
        isAdmin: state.isAdmin,
        optimize,
        maxWidth: 1920,
        autoEnhance,
        onProgress: (done, total, fname) => {
          statusEl.textContent = done < total
            ? `처리 중 (${done + 1}/${total}): ${fname}`
            : `완료! ${total}장 등록됨 (모든 계정 공유)`;
        },
      });
      const photoRes = await fetchPhotoIndex();
      state.photoIndex = photoRes.index;
      renderSearchResultList(state.filteredItems);
      const fmtMb = (b) => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(1)}MB` : `${Math.round(b / 1024)}KB`;
      const optNote = stats?.optimized && stats.totalOrigBytes > 0
        ? ` (${fmtMb(stats.totalOrigBytes)}→${fmtMb(stats.totalOutBytes)}, 1920px${stats.enhancedCount ? `·밝기보정 ${stats.enhancedCount}장` : ''})`
        : '';
      showToast(`현장 사진 ${inserted.length}장이 관리자 구글 드라이브에 저장되었습니다!${optNote}`, 'success', 5500);
      openDetailModal(item);
    } catch (err) {
      if (err.message === 'ADMIN_DRIVE_NOT_CONNECTED' || err.message === 'GDRIVE_NOT_CONNECTED') {
        statusEl.textContent = state.isAdmin
          ? '관리자 구글 드라이브 권한 미연결 — CRM 설정에서 1회 연결해 주세요.'
          : '관리자 구글 드라이브 연동이 아직 완료되지 않았습니다. 관리자에게 CRM Google 연동을 요청해 주세요.';
        if (state.isAdmin) {
          const openCrm = confirm(
            '모든 계정의 현장 사진을 관리자 구글 드라이브에 자동 저장하려면 관리자가 1회 Google 계정을 연결해야 합니다.\n\n' +
            '[확인]을 누르면 루미노미디어 CRM 설정 화면이 열립니다.'
          );
          if (openCrm) window.open('https://cheol7272.github.io/adflow-crm/#settings', '_blank', 'noopener');
        }
      } else {
        statusEl.textContent = `오류: ${err.message}`;
        showToast(`업로드 오류: ${err.message}`, 'error', 5000);
      }
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('btn-qp-save')?.addEventListener('click', async () => {
    const rawUrl = document.getElementById('qp-url').value.trim();
    const caption = document.getElementById('qp-caption').value.trim() || null;
    const scope = document.getElementById('qp-scope').value;
    const fileId = extractDriveFileId(rawUrl);
    if (!fileId) {
      showToast('올바른 구글 드라이브 공유 링크 또는 파일 ID를 입력해 주세요.', 'warning');
      return;
    }
    const { error } = await sb.from('map_complex_photos').insert({
      complex_key: normalizeComplexKey(item.name),
      complex_name: item.name,
      media_code: scope === 'media' ? item.media_code : null,
      external_key: item.external_key || null,
      drive_file_id: fileId,
      drive_url: rawUrl.startsWith('http') ? rawUrl : `https://drive.google.com/file/d/${fileId}/view`,
      caption,
      uploaded_by: state.user?.id || null,
      uploaded_by_email: state.user?.email || null,
    });
    if (error) {
      showToast(`사진 저장 실패: ${error.message}`, 'error');
      return;
    }
    const photoRes = await fetchPhotoIndex();
    state.photoIndex = photoRes.index;
    renderSearchResultList(state.filteredItems);
    showToast('설치 사진이 등록되었습니다! (엑셀 갱신 시에도 자동 유지됩니다)', 'success');
    openDetailModal(item);
  });
}

// ============================================================================
// 장바구니 & 최근 본 상품 (회원 Supabase DB / 비회원 localStorage)
// ============================================================================
async function loadUserLists() {
  if (state.user && state.dataSource === 'supabase') {
    const [cartRes, recRes] = await Promise.all([
      sb.from('map_user_carts').select('media_item_id, months').eq('user_id', state.user.id).order('created_at', { ascending: false }),
      sb.from('map_user_recent_views').select('media_item_id, viewed_at').eq('user_id', state.user.id).order('viewed_at', { ascending: false }).limit(30),
    ]);
    const itemMap = new Map(state.allItems.map(i => [i.id, i]));
    state.cart = (cartRes.data || []).map(r => ({ item: itemMap.get(r.media_item_id), months: r.months || 1 })).filter(x => x.item);
    state.recent = (recRes.data || []).map(r => itemMap.get(r.media_item_id)).filter(Boolean);
  } else {
    const itemMap = new Map(state.allItems.map(i => [i.id, i]));
    try {
      const savedCart = JSON.parse(localStorage.getItem(STORAGE_CART_KEY) || '[]');
      state.cart = savedCart.map(c => ({ item: itemMap.get(c.id) || c.snapshot, months: c.months || 1 })).filter(x => x.item);
    } catch { state.cart = []; }
    try {
      const savedRec = JSON.parse(localStorage.getItem(STORAGE_RECENT_KEY) || '[]');
      state.recent = savedRec.map(r => itemMap.get(r.id) || r.snapshot).filter(Boolean);
    } catch { state.recent = []; }
  }
  renderSidebarLists();
}

function persistGuestLists() {
  localStorage.setItem(STORAGE_CART_KEY, JSON.stringify(state.cart.map(c => ({ id: c.item.id, months: c.months, snapshot: c.item }))));
  localStorage.setItem(STORAGE_RECENT_KEY, JSON.stringify(state.recent.slice(0, 30).map(it => ({ id: it.id, snapshot: it }))));
}

async function addToCart(item) {
  if (state.cart.some(c => c.item.id === item.id)) return;
  state.cart.unshift({ item, months: 1 });
  if (state.user && state.dataSource === 'supabase') {
    await sb.from('map_user_carts').upsert({ user_id: state.user.id, media_item_id: item.id, months: 1 }, { onConflict: 'user_id,media_item_id' });
  } else {
    persistGuestLists();
  }
  renderSidebarLists();
  if (state.selectMode) renderSearchResultList(state.filteredItems);
  showToast(`"${item.name}" 장바구니에 담았습니다.`, 'success');
}

async function addMultipleToCart(items) {
  const existing = new Set(state.cart.map(c => c.item.id));
  const toAdd = items.filter(it => it && !existing.has(it.id));
  const skipped = items.length - toAdd.length;

  if (!toAdd.length) {
    showToast('선택한 단지는 이미 모두 장바구니에 담겨 있습니다.', 'warning');
    return;
  }

  for (let i = toAdd.length - 1; i >= 0; i--) {
    state.cart.unshift({ item: toAdd[i], months: 1 });
  }

  if (state.user && state.dataSource === 'supabase') {
    const rows = toAdd.map(it => ({ user_id: state.user.id, media_item_id: it.id, months: 1 }));
    await sb.from('map_user_carts').upsert(rows, { onConflict: 'user_id,media_item_id' });
  } else {
    persistGuestLists();
  }

  renderSidebarLists();
  const msg = skipped > 0
    ? `${toAdd.length}개 단지를 장바구니에 담았습니다. (이미 담긴 ${skipped}건 제외)`
    : `${toAdd.length}개 단지를 장바구니에 담았습니다!`;
  showToast(msg, 'success', 3800);
}

async function updateCartMonths(itemId, months) {
  const entry = state.cart.find(c => c.item.id === itemId);
  if (!entry) return;
  entry.months = months;
  if (state.user && state.dataSource === 'supabase') {
    await sb.from('map_user_carts').update({ months }).eq('user_id', state.user.id).eq('media_item_id', itemId);
  } else {
    persistGuestLists();
  }
  renderSidebarLists();
}

async function removeFromCart(itemId) {
  state.cart = state.cart.filter(c => c.item.id !== itemId);
  if (state.user && state.dataSource === 'supabase') {
    await sb.from('map_user_carts').delete().eq('user_id', state.user.id).eq('media_item_id', itemId);
  } else {
    persistGuestLists();
  }
  renderSidebarLists();
}

async function clearCart() {
  if (!state.cart.length) return;
  if (!confirm('장바구니의 모든 매체를 삭제할까요?')) return;
  state.cart = [];
  if (state.user && state.dataSource === 'supabase') {
    await sb.from('map_user_carts').delete().eq('user_id', state.user.id);
  } else {
    persistGuestLists();
  }
  renderSidebarLists();
  showToast('장바구니를 비웠습니다.');
}

async function recordRecentView(item) {
  state.recent = [item, ...state.recent.filter(r => r.id !== item.id)].slice(0, 30);
  if (state.user && state.dataSource === 'supabase') {
    await sb.from('map_user_recent_views').upsert({
      user_id: state.user.id,
      media_item_id: item.id,
      viewed_at: new Date().toISOString(),
    }, { onConflict: 'user_id,media_item_id' });
  } else {
    persistGuestLists();
  }
  renderSidebarLists();
}

function renderSidebarLists() {
  document.getElementById('cart-count-badge').textContent = state.cart.length;
  document.getElementById('recent-count-badge').textContent = state.recent.length;
  const miniCnt = document.getElementById('sidebar-mini-cnt');
  if (miniCnt) miniCnt.textContent = state.cart.length;

  // 장바구니 렌더
  const cartEl = document.getElementById('tab-cart-panel');
  let totalSum = 0;
  if (!state.cart.length) {
    cartEl.innerHTML = `<div class="sidebar-empty">장바구니가 비어 있습니다.<br>지도에서 핀을 클릭해 원하는 매체를 담아보세요.</div>`;
  } else {
    cartEl.innerHTML = state.cart.map(({ item, months }) => {
      const unitAmt = Number(item.monthly_price_15s) || 0;
      const subTotal = unitAmt * months;
      totalSum += subTotal;
      const periodLabel = '개월';
      return `
        <div class="side-card">
          <div class="side-card-top">
            <div class="side-card-title" data-open-id="${item.id}">
              <span class="badge-pin" style="background:${item.marker_color};color:${item.marker_text_color};">${escapeHtml(item.marker_text)}</span>
              <span>${escapeHtml(item.name)}</span>
            </div>
            <button type="button" class="btn btn-ghost btn-xs" data-remove-id="${item.id}" title="삭제">✕</button>
          </div>
          <div class="side-card-addr">${escapeHtml(item.media_name)} · ${escapeHtml(item.address_road || item.address_jibun || '')}</div>
          <div class="side-card-bottom">
            <select class="months-select" data-months-id="${item.id}">
              ${[1, 2, 3, 6, 12].map(m => `<option value="${m}" ${m === months ? 'selected' : ''}>${m}${periodLabel}</option>`).join('')}
            </select>
            <span class="side-card-price">${subTotal > 0 ? `${formatNumber(subTotal)}원` : '단가 문의'}</span>
          </div>
        </div>
      `;
    }).join('');

    cartEl.querySelectorAll('[data-open-id]').forEach(el => {
      el.addEventListener('click', () => {
        const found = state.cart.find(c => c.item.id === Number(el.dataset.openId))?.item;
        if (found) { state.engine.setCenter(found.lat, found.lng, 16); openDetailModal(found); }
      });
    });
    cartEl.querySelectorAll('[data-remove-id]').forEach(el => {
      el.addEventListener('click', () => removeFromCart(Number(el.dataset.removeId)));
    });
    cartEl.querySelectorAll('[data-months-id]').forEach(el => {
      el.addEventListener('change', () => updateCartMonths(Number(el.dataset.monthsId), Number(el.value)));
    });
  }
  document.getElementById('cart-total-amount').textContent = `${formatNumber(totalSum)}원`;

  // 최근 본 상품 렌더
  const recEl = document.getElementById('tab-recent-panel');
  if (!state.recent.length) {
    recEl.innerHTML = `<div class="sidebar-empty">최근 본 상품이 없습니다.</div>`;
  } else {
    recEl.innerHTML = state.recent.map(item => `
      <div class="side-card">
        <div class="side-card-top">
          <div class="side-card-title" data-rec-open="${item.id}">
            <span class="badge-pin" style="background:${item.marker_color};color:${item.marker_text_color};">${escapeHtml(item.marker_text)}</span>
            <span>${escapeHtml(item.name)}</span>
          </div>
        </div>
        <div class="side-card-addr">${escapeHtml(item.media_name)} · ${escapeHtml(item.address_road || item.address_jibun || '')}</div>
        <div class="side-card-bottom">
          <span class="side-card-price">${item.monthly_price_15s ? formatPrice(item.monthly_price_15s, item.price_unit) : '단가 문의'}</span>
          <button type="button" class="btn btn-outline btn-xs" data-rec-add="${item.id}">+ 담기</button>
        </div>
      </div>
    `).join('');

    recEl.querySelectorAll('[data-rec-open]').forEach(el => {
      el.addEventListener('click', () => {
        const found = state.recent.find(r => r.id === Number(el.dataset.recOpen));
        if (found) { state.engine.setCenter(found.lat, found.lng, 16); openDetailModal(found); }
      });
    });
    recEl.querySelectorAll('[data-rec-add]').forEach(el => {
      el.addEventListener('click', () => {
        const found = state.recent.find(r => r.id === Number(el.dataset.recAdd));
        if (found) addToCart(found);
      });
    });
  }
}

// 장바구니 엑셀 다운로드 (SheetJS)
function exportCartToExcel() {
  if (!state.cart.length) {
    showToast('다운로드할 매체가 장바구니에 없습니다.', 'warning');
    return;
  }
  const rows = state.cart.map(({ item, months }, idx) => {
    const unitAmt = Number(item.monthly_price_15s) || 0;
    return {
      '번호': idx + 1,
      '매체명': item.media_name,
      '구분': item.building_type || '',
      '단지명/현장명': item.name,
      '상태': item.install_status_label || '운영중',
      '지역': [item.region_sido, item.region_sigungu, item.region_dong].filter(Boolean).join(' '),
      '주소': item.address_road || item.address_jibun || '',
      '세대수': item.households ?? '',
      '설치대수': item.device_count ?? '',
      '설치위치': getInstallLocationForItem(state.notesIndex, item) || '',
      '단가기준': item.price_unit === '4주' ? '월' : item.price_unit,
      '15초 월 단가': item.price_text || unitAmt,
      '집행기간(개월)': months,
      '예상금액(VAT별도)': unitAmt * months,
      '비고': item.remarks || '',
    };
  });

  const total = rows.reduce((acc, r) => acc + (Number(r['예상금액(VAT별도)']) || 0), 0);
  rows.push({
    '번호': '합계',
    '매체명': `총 ${state.cart.length}개 단지`,
    '예상금액(VAT별도)': total,
  });

  const ws = window.XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 6 }, { wch: 16 }, { wch: 10 }, { wch: 28 }, { wch: 12 }, { wch: 18 },
    { wch: 36 }, { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 18 }, { wch: 12 }, { wch: 18 }, { wch: 24 },
  ];
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, ws, '매체_견적_리스트');
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const filename = `애드맵_매체장바구니_${today}.xlsx`;
  if (window.AndroidBridge && typeof window.AndroidBridge.saveBase64File === 'function') {
    const b64 = window.XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
    window.AndroidBridge.saveBase64File(filename, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', b64);
  } else {
    window.XLSX.writeFile(wb, filename);
    showToast('장바구니 엑셀 파일이 다운로드되었습니다.', 'success');
  }
}

// ============================================================================
// 회원 인증 (Supabase Auth)
// ============================================================================
async function refreshAuthState() {
  state.user = await getCurrentUser();
  state.isAdmin = state.user ? await checkIsAdmin() : false;

  const emailEl = document.getElementById('auth-user-email');
  const roleEl = document.getElementById('auth-user-role');
  const btnsEl = document.getElementById('auth-action-btns');

  if (state.user) {
    let displayName = state.user.email;
    try {
      const { data: prof } = await sb.from('user_profiles').select('display_name, role').eq('user_id', state.user.id).maybeSingle();
      if (prof?.display_name) displayName = `${prof.display_name} (${state.user.email})`;
    } catch { /* ignore if profile absent */ }
    emailEl.textContent = displayName;
    roleEl.textContent = state.isAdmin ? '🔗 루미노미디어 CRM 연동 · 관리자' : '🔗 루미노미디어 CRM 연동 계정';
    btnsEl.innerHTML = `
      <a href="https://cheol7272.github.io/adflow-crm/" target="_blank" rel="noopener" class="btn btn-outline btn-xs" title="루미노미디어 CRM 열기">CRM</a>
      <button type="button" class="btn btn-outline btn-xs" id="btn-logout">로그아웃</button>
    `;
    document.getElementById('btn-logout').addEventListener('click', async () => {
      await sb.auth.signOut();
      lockAppAndRequireAuth();
      showToast('로그아웃되었습니다.');
    });
  } else {
    emailEl.textContent = '비회원 모드';
    roleEl.textContent = '루미노미디어 CRM 계정으로 연동 로그인';
    btnsEl.innerHTML = `<button type="button" class="btn btn-primary btn-xs" id="btn-open-auth">로그인</button>`;
    document.getElementById('btn-open-auth').addEventListener('click', () => openModal('auth-modal'));
  }

  // 상세창이 열려있는 상태에서 로그인/권한이 확인되면 즉시 입력란 반영
  if (state.activeDetailItem && document.getElementById('detail-modal')?.classList.contains('open')) {
    openDetailModal(state.activeDetailItem);
  }
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const errEl = document.getElementById('auth-error-msg');
  const btn = document.getElementById('btn-auth-submit');
  errEl.style.display = 'none';
  btn.disabled = true;

  try {
    if (state.authMode === 'login') {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      showToast('로그인되었습니다.', 'success');
      closeModal('auth-modal');
      await refreshAuthState();
      await loadUserLists();
    } else {
      const { error } = await sb.auth.signUp({ email, password });
      if (error) throw error;
      showToast('회원가입 완료! 이메일 인증 또는 바로 로그인해 주세요.', 'success', 4500);
      setAuthMode('login');
    }
  } catch (err) {
    errEl.textContent = err.message || '인증 오류가 발생했습니다.';
    errEl.style.display = 'block';
  } finally {
    btn.disabled = false;
  }
}

function setAuthMode(mode) {
  state.authMode = mode;
  document.getElementById('auth-modal-title').textContent = mode === 'login' ? '로그인' : '회원가입';
  document.getElementById('btn-auth-submit').textContent = mode === 'login' ? '로그인' : '회원가입 완료';
  document.getElementById('btn-mode-login').className = `btn btn-sm ${mode === 'login' ? 'btn-primary' : 'btn-outline'}`;
  document.getElementById('btn-mode-signup').className = `btn btn-sm ${mode === 'signup' ? 'btn-primary' : 'btn-outline'}`;
}

// ============================================================================
// 이벤트 바인딩 & 모달 헬퍼
// ============================================================================
function openModal(id) { document.getElementById(id)?.classList.add('open'); }
function closeModal(id) { document.getElementById(id)?.classList.remove('open'); }

function bindUIEvents() {
  // 초기 웰컴 오버레이
  const closeWelcome = () => document.getElementById('welcome-overlay').classList.add('hidden');
  document.getElementById('btn-skip-welcome').addEventListener('click', closeWelcome);
  document.getElementById('btn-welcome-browse').addEventListener('click', closeWelcome);
  document.getElementById('welcome-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const kw = document.getElementById('welcome-keyword').value;
    closeWelcome();
    executeKeywordSearch(kw);
  });
  document.querySelectorAll('.quick-region-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      closeWelcome();
      executeKeywordSearch(btn.dataset.region);
    });
  });

  // 좌측 패널 접기/펼치기
  document.getElementById('btn-toggle-panel').addEventListener('click', (e) => {
    const panel = document.getElementById('search-panel');
    panel.classList.toggle('collapsed');
    e.currentTarget.textContent = panel.classList.contains('collapsed') ? '▼' : '▲';
  });

  // 지도 검색 폼
  document.getElementById('map-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    executeKeywordSearch(document.getElementById('search-keyword').value);
  });

  // 매체 전체 선택/해제
  document.getElementById('btn-toggle-all-media').addEventListener('click', () => {
    if (state.selectedMediaIds.size === state.mediaTypes.length) {
      state.selectedMediaIds.clear();
    } else {
      state.mediaTypes.forEach(mt => state.selectedMediaIds.add(mt.id));
    }
    renderMediaChips();
    applyFiltersAndRender();
  });

  // 건물 유형 필터
  document.querySelectorAll('#building-type-pills .pill-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#building-type-pills .pill-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.selectedBuildingType = btn.dataset.btype;
      applyFiltersAndRender();
    });
  });

  // 반경 검색 필터
  document.querySelectorAll('#radius-pills .pill-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#radius-pills .pill-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.radiusM = Number(btn.dataset.radius) || 0;
      if (state.radiusM > 0) {
        const b = state.engine.getBounds();
        state.radiusCenter = { lat: b.centerLat, lng: b.centerLng };
      } else {
        state.radiusCenter = null;
      }
      applyFiltersAndRender();
    });
  });

  // 다중 선택하기 모드 토글 / 전체선택 / 선택 일괄 장바구니 담기
  document.getElementById('btn-toggle-select-mode')?.addEventListener('click', () => {
    state.selectMode = !state.selectMode;
    if (!state.selectMode) state.selectedItemIds.clear();
    renderSearchResultList(state.filteredItems);
  });

  document.getElementById('chk-select-all-visible')?.addEventListener('change', (e) => {
    const visibleSlice = state.filteredItems.slice(0, 120);
    if (e.target.checked) {
      visibleSlice.forEach(it => state.selectedItemIds.add(it.id));
    } else {
      visibleSlice.forEach(it => state.selectedItemIds.delete(it.id));
    }
    renderSearchResultList(state.filteredItems);
  });

  document.getElementById('btn-bulk-add-cart')?.addEventListener('click', async () => {
    if (!state.selectedItemIds.size) return;
    const itemMap = new Map(state.allItems.map(i => [i.id, i]));
    const selectedItems = [...state.selectedItemIds].map(id => itemMap.get(id)).filter(Boolean);
    await addMultipleToCart(selectedItems);
    state.selectedItemIds.clear();
    state.selectMode = false;
    renderSearchResultList(state.filteredItems);
  });

  // 필터 초기화
  document.getElementById('btn-reset-filters').addEventListener('click', () => {
    state.keyword = '';
    state.selectedBuildingType = '';
    state.radiusM = 0;
    state.radiusCenter = null;
    state.engine.clearSearchMarker();
    state.boundsOnly = true;
    state.mediaTypes.forEach(mt => state.selectedMediaIds.add(mt.id));
    document.getElementById('search-keyword').value = '';
    document.querySelectorAll('#building-type-pills .pill-btn').forEach((b, i) => b.classList.toggle('active', i === 0));
    document.querySelectorAll('#radius-pills .pill-btn').forEach((b, i) => b.classList.toggle('active', i === 0));
    const boundsBtn = document.getElementById('btn-search-in-bounds');
    boundsBtn.classList.add('active');
    boundsBtn.textContent = '🔄 현 지도 자동검색 ON';
    applyFiltersAndRender();
  });

  // 홈 & 현 지도 자동검색 토글
  document.getElementById('btn-home-center').addEventListener('click', () => {
    state.engine.setCenter(state.siteConfig.defaultLat || DEFAULT_CENTER.lat, state.siteConfig.defaultLng || DEFAULT_CENTER.lng, 13);
  });
  document.getElementById('btn-search-in-bounds').addEventListener('click', (e) => {
    state.boundsOnly = !state.boundsOnly;
    e.currentTarget.classList.toggle('active', state.boundsOnly);
    e.currentTarget.textContent = state.boundsOnly ? '🔄 현 지도 자동검색 ON' : '🌐 전국 전체 보기';
    applyFiltersAndRender();
    showToast(
      state.boundsOnly
        ? `현 지도 영역 내 매체 ${formatNumber(state.filteredItems.length)}건을 자동 표시합니다.`
        : `전국 전체 매체 ${formatNumber(state.filteredItems.length)}건을 표시합니다.`
    );
  });

  // 로드뷰 분할 토글
  const toggleRoadview = (lat, lng, label) => {
    const stage = document.getElementById('map-stage');
    const btn = document.getElementById('btn-toggle-roadview');
    if (lat && lng) {
      state.roadviewOpen = true;
    } else {
      state.roadviewOpen = !state.roadviewOpen;
    }
    stage.classList.toggle('roadview-open', state.roadviewOpen);
    btn.classList.toggle('active', state.roadviewOpen);
    setTimeout(() => state.engine.invalidateSize(), 240);

    if (state.roadviewOpen) {
      const b = state.engine.getBounds();
      state.engine.openRoadviewAt(lat || b.centerLat, lng || b.centerLng, label || '현재 지도 중심');
      setTimeout(() => {
        document.getElementById('btn-close-rv-inner')?.addEventListener('click', () => toggleRoadview());
      }, 60);
    }
  };
  document.getElementById('btn-toggle-roadview').addEventListener('click', () => toggleRoadview());

  // 우측 사이드바 접기/펼치기 (기본 닫힘, 우측 탭으로 토글)
  const toggleRightSidebar = () => {
    const sbEl = document.getElementById('right-sidebar');
    sbEl.classList.toggle('collapsed');
    const isCollapsed = sbEl.classList.contains('collapsed');
    const arrowEl = document.getElementById('sidebar-tab-arrow');
    if (arrowEl) arrowEl.textContent = isCollapsed ? '◀' : '▶';
    setTimeout(() => state.engine?.invalidateSize(), 240);
  };
  document.getElementById('btn-toggle-sidebar').addEventListener('click', toggleRightSidebar);

  document.querySelectorAll('.sidebar-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.sidebar-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      const isCart = tab.dataset.tab === 'cart';
      document.getElementById('tab-cart-panel').classList.toggle('hidden', !isCart);
      document.getElementById('tab-recent-panel').classList.toggle('hidden', isCart);
      document.getElementById('cart-footer').classList.toggle('hidden', !isCart);
    });
  });

  // 장바구니 액션 (견적서 발송 / 엑셀 / 삭제)
  document.getElementById('btn-open-quote-modal')?.addEventListener('click', () => {
    openCrmQuoteModal({
      cart: state.cart,
      notesIndex: state.notesIndex,
      user: state.user,
      onNeedLogin: () => openModal('auth-modal'),
    });
  });
  document.getElementById('btn-export-cart-excel').addEventListener('click', exportCartToExcel);
  document.getElementById('btn-clear-cart').addEventListener('click', clearCart);

  // 상세 모달 버튼
  document.getElementById('btn-detail-add-cart').addEventListener('click', () => {
    if (state.activeDetailItem) {
      addToCart(state.activeDetailItem);
      document.getElementById('btn-detail-add-cart').textContent = '✓ 이미 장바구니에 담김';
      document.getElementById('btn-detail-add-cart').disabled = true;
    }
  });
  document.getElementById('btn-detail-roadview').addEventListener('click', () => {
    if (state.activeDetailItem) {
      const it = state.activeDetailItem;
      closeModal('detail-modal');
      toggleRoadview(it.lat, it.lng, it.name);
    }
  });

  // 인증 모달
  document.getElementById('btn-open-auth').addEventListener('click', () => openModal('auth-modal'));
  document.getElementById('btn-mode-login').addEventListener('click', () => setAuthMode('login'));
  document.getElementById('btn-mode-signup').addEventListener('click', () => setAuthMode('signup'));
  document.getElementById('auth-form').addEventListener('submit', handleAuthSubmit);

  // 모달 닫기
  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach(bd => {
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.classList.remove('open');
    });
  });
}

bootstrap();
