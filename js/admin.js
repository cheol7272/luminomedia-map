import { formatNumber, escapeHtml, showToast } from './config.js';
import { sb, getCurrentUser, checkIsAdmin, fetchSiteConfig, fetchMediaTypes } from './supabase-client.js?v=20261231a';
import {
  parseMediaMeet,
  parseFocusMedia,
  parseTownboardS,
  parseTownboardL,
  parseHyundaiHT,
  parseCustomExcel,
  previewWorkbookSheet,
} from './excel-parsers.js?v=20261230j';
import {
  normalizeComplexKey,
  extractDriveFileId,
  getDriveImageUrls,
  fetchComplexNotesIndex,
  getInstallLocationForItem,
  saveComplexInstallLocation,
  checkAdminDriveUploadStatus,
  uploadComplexPhotoFiles,
} from './drive-photos.js?v=20261231d';

const BUNDLED_SYNC_LIST = [
  { code: 'mediameet', name: '미디어믿', file: './data/mediameet.json', origFile: 'MEDIA_MEET_설치리스트_261207.xlsx', excluded: 3 },
  { code: 'focusmedia', name: '포커스미디어', file: './data/focusmedia.json', origFile: '엘리베이터TV_설치리스트(외부용)_261207.xlsx', excluded: 0 },
  { code: 'townboard_s', name: '타운보드S', file: './data/townboard_s.json', origFile: '타운보드_구좌현황_리스트_261209.xlsx', excluded: 0 },
  { code: 'townboard_l', name: '타운보드L', file: './data/townboard_l.json', origFile: '타운보드_구좌현황_리스트_261209.xlsx', excluded: 0 },
  { code: 'hyundai_ht', name: '현대HT 전자게시판', file: './data/hyundai_ht.json', origFile: 'HTPOST_가동리스트_로컬파트너사_261212.xlsx', excluded: 0 },
];

const adminState = {
  user: null,
  siteConfig: null,
  mediaTypes: [],
  newMediaWb: null,
  newMediaFileName: '',
  geocodeRunning: false,
};

// ============================================================================
// 부트스트랩 & 관리자 인증 게이트
// ============================================================================
async function init() {
  bindLoginEvents();
  window.addEventListener('storage', async (ev) => {
    if (ev.key && ev.key.includes('auth-token')) {
      const u = await getCurrentUser();
      if (u && (await checkIsAdmin())) {
        if (!adminState.user) enterAdminConsole(u);
      } else if (adminState.user) {
        adminState.user = null;
        window.location.reload();
      }
    }
  });
  const user = await getCurrentUser();
  if (user) {
    const ok = await checkIsAdmin();
    if (ok) {
      enterAdminConsole(user);
      return;
    }
    const errEl = document.getElementById('admin-login-error');
    if (errEl) {
      errEl.textContent = `현재 로그인된 CRM 계정(${user.email})은 관리자 권한이 없습니다. 관리자 계정으로 로그인해 주세요.`;
      errEl.style.display = 'block';
    }
  }
  document.getElementById('admin-login-screen').classList.remove('hidden');
  document.getElementById('admin-app').classList.add('hidden');
}

function bindLoginEvents() {
  document.getElementById('admin-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('admin-email').value.trim();
    const password = document.getElementById('admin-password').value;
    const errEl = document.getElementById('admin-login-error');
    const btn = document.getElementById('btn-admin-login');
    errEl.style.display = 'none';
    btn.disabled = true;

    try {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      const isAdmin = await checkIsAdmin();
      if (!isAdmin) {
        await sb.auth.signOut();
        throw new Error('관리자 권한이 없는 계정입니다. (public.map_admins 등록 필요)');
      }
      enterAdminConsole(data.user);
    } catch (err) {
      errEl.textContent = err.message || '로그인에 실패했습니다.';
      errEl.style.display = 'block';
    } finally {
      btn.disabled = false;
    }
  });
}

async function enterAdminConsole(user) {
  adminState.user = user;
  document.getElementById('admin-login-screen').classList.add('hidden');
  document.getElementById('admin-app').classList.remove('hidden');
  document.getElementById('nav-admin-email').textContent = user.email;

  bindConsoleNavigation();
  bindDashboardEvents();
  bindNewMediaWizard();
  bindPhotoManagerEvents();
  bindSettingsEvents();

  await refreshAllData();

  // URL 해시(#settings 등) 지원
  const hash = window.location.hash.replace('#', '');
  if (hash && document.getElementById(`sec-${hash}`)) {
    switchSection(hash);
  }
}

function bindConsoleNavigation() {
  document.querySelectorAll('.admin-nav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchSection(btn.dataset.section));
  });
  document.getElementById('btn-admin-logout').addEventListener('click', async () => {
    await sb.auth.signOut();
    window.location.reload();
  });
}

function switchSection(sec) {
  document.querySelectorAll('.admin-nav-btn').forEach(b => b.classList.toggle('active', b.dataset.section === sec));
  ['dashboard', 'upload', 'new-media', 'photos', 'items', 'settings'].forEach(s => {
    document.getElementById(`sec-${s}`).classList.toggle('hidden', s !== sec);
  });
  if (sec === 'items') {
    loadManageItems();
    loadHyundaiHTLocations();
  }
  if (sec === 'photos') {
    updatePhotoGDriveStatus();
    loadPhotoList();
  }
}

// ============================================================================
// 전체 데이터 새로고침 (대시보드, 업로드 카드, 설정)
// ============================================================================
async function refreshAllData() {
  adminState.siteConfig = await fetchSiteConfig();
  adminState.mediaTypes = await fetchMediaTypes(true);

  const [totalRes, exactRes, logsRes] = await Promise.all([
    sb.from('map_media_items').select('id', { count: 'exact', head: true }),
    sb.from('map_media_items').select('id', { count: 'exact', head: true }).eq('geocode_status', 'exact'),
    sb.from('map_upload_logs').select('*').order('created_at', { ascending: false }).limit(20),
  ]);

  const totalItems = totalRes.count || 0;
  const exactItems = exactRes.count || 0;

  document.getElementById('kpi-media-count').textContent = `${adminState.mediaTypes.length}개`;
  document.getElementById('kpi-item-count').textContent = `${formatNumber(totalItems)}건`;
  document.getElementById('kpi-item-sub').textContent = totalItems > 0 ? 'Supabase 실시간 서비스 중' : '초기 동기화 버튼을 눌러 적재하세요';
  document.getElementById('kpi-exact-count').textContent = totalItems > 0
    ? `${formatNumber(exactItems)}건 (${Math.round((exactItems / totalItems) * 100)}%)`
    : '0건';
  document.getElementById('kpi-engine-status').textContent = adminState.siteConfig?.kakaoJsKey ? '카카오맵 연결됨' : '기본 지도 (키 미입력)';

  // 대시보드 매체 테이블
  const tbody = document.getElementById('dashboard-media-tbody');
  tbody.innerHTML = adminState.mediaTypes.map(mt => `
    <tr>
      <td><span class="badge-pin" style="background:${mt.marker_color};color:${mt.marker_text_color};">${escapeHtml(mt.marker_text)}</span></td>
      <td class="font-bold">${escapeHtml(mt.name)}</td>
      <td><span class="badge badge-neutral">${escapeHtml(mt.parser_preset)}</span></td>
      <td>${escapeHtml(mt.price_unit)}</td>
      <td class="font-bold">${formatNumber(mt.row_count || 0)}건</td>
      <td class="text-sm text-muted">${escapeHtml(mt.last_filename || '-')}</td>
      <td class="text-sm text-muted">${mt.last_uploaded_at ? new Date(mt.last_uploaded_at).toLocaleString('ko-KR') : '-'}</td>
      <td>${mt.is_active ? '<span class="badge badge-success">활성</span>' : '<span class="badge badge-neutral">비활성</span>'}</td>
    </tr>
  `).join('');

  // 업로드 이력
  const logsTbody = document.getElementById('dashboard-logs-tbody');
  const logs = logsRes.data || [];
  logsTbody.innerHTML = logs.length
    ? logs.map(l => `
      <tr>
        <td class="text-sm text-muted">${new Date(l.created_at).toLocaleString('ko-KR')}</td>
        <td class="font-bold">${escapeHtml(l.media_type_name)}</td>
        <td class="text-sm">${escapeHtml(l.filename)}</td>
        <td class="font-bold" style="color:var(--success);">${formatNumber(l.inserted_rows)}건</td>
        <td class="text-sm text-muted">${formatNumber(l.excluded_rows)}건</td>
        <td class="text-sm text-muted">${escapeHtml(l.uploaded_by_email || '-')}</td>
      </tr>
    `).join('')
    : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:20px;">아직 업로드 이력이 없습니다.</td></tr>`;

  renderUploadCards();
  renderManageMediaTable();
  populateSelects();
  fillSettingsForm();
}

// ============================================================================
// 원클릭 초기 4개 엑셀(9,702건) → Supabase DB 일괄 적재
// ============================================================================
function bindDashboardEvents() {
  document.getElementById('btn-refresh-dashboard').addEventListener('click', refreshAllData);
  document.getElementById('btn-sync-bundled-db').addEventListener('click', syncBundledDataToSupabase);
}

async function syncBundledDataToSupabase() {
  if (!confirm('초기 4개 엑셀 파일(미디어믿·포커스미디어·타운보드S/L·현대HT, 총 9,702건)을 Supabase DB에 일괄 적재하시겠습니까?\n(기존 해당 매체 데이터는 최신 데이터로 교체됩니다.)')) {
    return;
  }

  const btn = document.getElementById('btn-sync-bundled-db');
  const wrap = document.getElementById('sync-progress-wrap');
  const bar = document.getElementById('sync-progress-bar');
  const msg = document.getElementById('sync-progress-msg');
  const pct = document.getElementById('sync-progress-pct');

  btn.disabled = true;
  wrap.classList.remove('hidden');

  try {
    const codeMap = new Map(adminState.mediaTypes.map(m => [m.code, m]));
    const datasets = [];
    let grandTotal = 0;

    msg.textContent = '로컬 파싱 JSON 읽는 중...';
    for (const item of BUNDLED_SYNC_LIST) {
      const mt = codeMap.get(item.code);
      if (!mt) continue;
      const res = await fetch(item.file);
      if (!res.ok) throw new Error(`${item.file} 로드 실패`);
      const rows = await res.json();
      datasets.push({ ...item, mediaTypeId: mt.id, rows });
      grandTotal += rows.length;
    }

    let insertedSoFar = 0;
    for (const ds of datasets) {
      msg.textContent = `[${ds.name}] 기존 데이터 정리 중...`;
      await replaceMediaItemsInChunks(ds.mediaTypeId, ds.rows, (doneInDs) => {
        const cur = insertedSoFar + doneInDs;
        const p = Math.min(100, Math.round((cur / grandTotal) * 100));
        bar.style.width = `${p}%`;
        pct.textContent = `${p}%`;
        msg.textContent = `[${ds.name}] 적재 중... (${formatNumber(doneInDs)} / ${formatNumber(ds.rows.length)}건)`;
      });
      insertedSoFar += ds.rows.length;

      await finalizeMediaUploadMeta(ds.mediaTypeId, ds.name, ds.origFile, ds.rows.length, ds.excluded);
    }

    bar.style.width = '100%';
    pct.textContent = '100%';
    msg.textContent = `완료! 총 ${formatNumber(grandTotal)}건이 Supabase DB에 적재되었습니다.`;
    showToast(`총 ${formatNumber(grandTotal)}건 Supabase DB 적재 완료!`, 'success', 4500);
    await refreshAllData();
  } catch (err) {
    console.error(err);
    showToast(`적재 오류: ${err.message}`, 'error', 5000);
    msg.textContent = `오류: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// 공통 청크 교체 업로드 유틸 (500건 단위)
async function replaceMediaItemsInChunks(mediaTypeId, items, onProgress) {
  const { error: delErr } = await sb.from('map_media_items').delete().eq('media_type_id', mediaTypeId);
  if (delErr) throw delErr;

  const chunkSize = 500;
  let done = 0;
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize).map(row => ({
      media_type_id: mediaTypeId,
      external_key: row.external_key ?? null,
      name: row.name,
      building_type: row.building_type ?? null,
      region_sido: row.region_sido ?? null,
      region_sigungu: row.region_sigungu ?? null,
      region_dong: row.region_dong ?? null,
      address_road: row.address_road ?? null,
      address_jibun: row.address_jibun ?? null,
      lat: row.lat ?? null,
      lng: row.lng ?? null,
      geocode_status: row.geocode_status || 'approx',
      built_year: row.built_year ?? null,
      households: row.households ?? null,
      population: row.population ?? null,
      pyeong: row.pyeong ?? null,
      floors: row.floors ?? null,
      device_count: row.device_count ?? null,
      device_detail: row.device_detail || {},
      unit_price_15s: row.unit_price_15s ?? null,
      monthly_price_15s: row.monthly_price_15s ?? null,
      unit_price_30s: row.unit_price_30s ?? null,
      monthly_price_30s: row.monthly_price_30s ?? null,
      price_unit: row.price_unit || '월',
      price_text: row.price_text ?? null,
      is_premium: Boolean(row.is_premium),
      install_status: row.install_status || 'active',
      install_status_label: row.install_status_label ?? null,
      remarks: row.remarks ?? null,
      extra_fields: row.extra_fields || {},
      is_active: true,
    }));

    const { error: insErr } = await sb.from('map_media_items').insert(chunk);
    if (insErr) throw insErr;
    done += chunk.length;
    if (onProgress) onProgress(done);
  }
}

async function finalizeMediaUploadMeta(mediaTypeId, mediaName, filename, insertedRows, excludedRows) {
  await sb.from('map_media_types').update({
    row_count: insertedRows,
    last_uploaded_at: new Date().toISOString(),
    last_filename: filename,
    updated_at: new Date().toISOString(),
  }).eq('id', mediaTypeId);

  await sb.from('map_upload_logs').insert({
    media_type_id: mediaTypeId,
    media_type_name: mediaName,
    filename,
    total_rows: insertedRows + excludedRows,
    inserted_rows: insertedRows,
    excluded_rows: excludedRows,
    uploaded_by: adminState.user?.id || null,
    uploaded_by_email: adminState.user?.email || null,
  });
}

// ============================================================================
// 2. 매체별 엑셀 DB 갱신 카드 (4개 프리셋 + 추후 추가된 커스텀 매체 전부 표시)
// ============================================================================
async function loadGeocodeCacheMap() {
  const map = new Map();
  const pageSize = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await sb
      .from('map_geocode_cache')
      .select('address_key, lat, lng')
      .order('address_key', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) {
      console.warn('지오코드 캐시 조회 오류:', error);
      break;
    }
    if (!data || !data.length) break;
    for (const r of data) {
      const k = String(r.address_key || '').replace(/\s+/g, ' ').trim();
      if (k) map.set(k, { lat: r.lat, lng: r.lng });
    }
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return map;
}

function renderUploadCards() {
  const grid = document.getElementById('preset-upload-grid');
  const mtByCode = new Map(adminState.mediaTypes.map(m => [m.code, m]));

  const cards = [
    {
      key: 'mediameet',
      title: '1. 미디어믿 (MediaMeet)',
      badges: [mtByCode.get('mediameet')].filter(Boolean),
      rules: [
        '설치 리스트 시트만 반영 (리모델링 현황 시트 무시)',
        '합계 0 또는 리모델링 단지 자동 제외',
        'C열 노란색 배경(만첨) 및 구좌 정보 무시',
        '15초 / 30초 월 광고료 이중 단가 반영',
      ],
    },
    {
      key: 'focusmedia',
      title: '2. 포커스미디어 (Focus Media)',
      badges: [mtByCode.get('focusmedia')].filter(Boolean),
      rules: [
        '서울생활권 동네상권정보 시트만 반영 (신규아파트 무시)',
        '분홍색 배경 무시, 1개월 단가 기준 반영',
        '판매수량 → 설치대수로 표시 (SFDC ID · 비판매수량 미표기)',
      ],
    },
    {
      key: 'townboard',
      title: '3. 타운보드 S + L 통합 파일',
      badges: [mtByCode.get('townboard_s'), mtByCode.get('townboard_l')].filter(Boolean),
      rules: [
        '엑셀 1개 업로드로 타운보드S(T) + 타운보드L(TL) 동시 갱신',
        '타운보드S 신규설치단지 시트 및 만첨·구좌 정보 무시',
        '타운보드L 단지명의 _L 표기 그대로 유지',
      ],
    },
    {
      key: 'hyundai_ht',
      title: '4. 현대HT 전자게시판 (HT POST)',
      badges: [mtByCode.get('hyundai_ht')].filter(Boolean),
      rules: [
        'HT_로컬파트너사 시트만 반영 (숨김 5개 내부 시트 완전 제외)',
        'J열(정책/수수료) 완전 제외, 설치예정/계약예정 배지 표기',
        '현장명 앞 지역 접두사(서울_, 경기_, 인천_) 자동 삭제',
      ],
    },
  ];

  // 추후 등록된 커스텀 매체 카드도 자동 추가!
  for (const mt of adminState.mediaTypes) {
    if (mt.parser_preset === 'custom') {
      cards.push({
        key: `custom_${mt.id}`,
        customMediaType: mt,
        title: `${mt.name} (커스텀 매체)`,
        badges: [mt],
        rules: [
          `시트: ${mt.parser_config?.sheetName || '첫 번째 시트'} (시작행: ${mt.parser_config?.dataStartRow || 2}행)`,
          `단가 기준: ${mt.price_unit}`,
          '저장된 컬럼 매핑 규칙으로 자동 파싱',
        ],
      });
    }
  }

  grid.innerHTML = cards.map(c => {
    const badgesHtml = c.badges.map(b =>
      `<span class="badge-pin" style="background:${b.marker_color};color:${b.marker_text_color};">${escapeHtml(b.marker_text)}</span>`
    ).join(' ');
    const countText = c.badges.map(b => `${b.name} ${formatNumber(b.row_count || 0)}건`).join(' / ');
    return `
      <div class="upload-card" data-upload-key="${c.key}">
        <div class="upload-card-head">
          <div style="display:flex;align-items:center;gap:8px;">
            ${badgesHtml}
            <strong style="font-size:15px;">${escapeHtml(c.title)}</strong>
          </div>
        </div>
        <div class="text-sm text-muted">현재 DB: <strong>${escapeHtml(countText || '0건')}</strong></div>
        <ul class="rule-list">${c.rules.map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
        <div class="dropzone" id="dz-${c.key}">
          <strong>클릭하거나 .xlsx 파일 드래그</strong>
          <div class="text-sm text-muted" style="margin-top:3px;">업로드 즉시 규칙 적용 후 DB 교체</div>
          <input type="file" id="fi-${c.key}" accept=".xlsx,.xls" class="hidden" />
        </div>
        <div class="progress-wrap hidden" id="pw-${c.key}">
          <div class="progress-track"><div class="progress-bar" id="pb-${c.key}"></div></div>
          <div class="progress-text"><span id="pm-${c.key}"></span><span id="pp-${c.key}">0%</span></div>
        </div>
      </div>
    `;
  }).join('');

  // 이벤트 연결
  for (const c of cards) {
    const dz = document.getElementById(`dz-${c.key}`);
    const fi = document.getElementById(`fi-${c.key}`);
    dz.addEventListener('click', () => fi.click());
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handlePresetFileUpload(c, e.dataTransfer.files[0]);
    });
    fi.addEventListener('change', () => {
      if (fi.files[0]) handlePresetFileUpload(c, fi.files[0]);
      fi.value = '';
    });
  }
}

async function handlePresetFileUpload(card, file) {
  const pw = document.getElementById(`pw-${card.key}`);
  const pb = document.getElementById(`pb-${card.key}`);
  const pm = document.getElementById(`pm-${card.key}`);
  const pp = document.getElementById(`pp-${card.key}`);
  pw.classList.remove('hidden');
  pb.style.width = '5%';
  pm.textContent = '엑셀 파일 분석 중...';
  pp.textContent = '5%';

  try {
    const buf = await file.arrayBuffer();
    const wb = window.XLSX.read(buf, { type: 'array' });
    const cache = await loadGeocodeCacheMap();
    const mtByCode = new Map(adminState.mediaTypes.map(m => [m.code, m]));

    const jobs = [];
    if (card.key === 'mediameet') {
      const mt = mtByCode.get('mediameet');
      const res = parseMediaMeet(wb, mt.id, cache);
      jobs.push({ mt, ...res });
    } else if (card.key === 'focusmedia') {
      const mt = mtByCode.get('focusmedia');
      const res = parseFocusMedia(wb, mt.id, cache);
      jobs.push({ mt, ...res });
    } else if (card.key === 'townboard') {
      const mtS = mtByCode.get('townboard_s');
      const mtL = mtByCode.get('townboard_l');
      jobs.push({ mt: mtS, ...parseTownboardS(wb, mtS.id, cache) });
      jobs.push({ mt: mtL, ...parseTownboardL(wb, mtL.id, cache) });
    } else if (card.key === 'hyundai_ht') {
      const mt = mtByCode.get('hyundai_ht');
      const res = parseHyundaiHT(wb, mt.id, cache);
      jobs.push({ mt, ...res });
    } else if (card.customMediaType) {
      const mt = card.customMediaType;
      const res = parseCustomExcel(wb, mt, cache);
      jobs.push({ mt, ...res });
    }

    const summaryText = jobs.map(j => `${j.mt.name}: ${formatNumber(j.items.length)}건 (제외 ${j.excluded}건)`).join('\n');
    if (!confirm(`파일 분석 완료 (${file.name})\n\n${summaryText}\n\nSupabase DB에 반영하시겠습니까?`)) {
      pw.classList.add('hidden');
      return;
    }

    let totalRows = jobs.reduce((a, j) => a + j.items.length, 0);
    let approxRows = jobs.reduce((a, j) => a + j.items.filter(it => it.geocode_status !== 'exact').length, 0);
    let doneAll = 0;
    for (const j of jobs) {
      await replaceMediaItemsInChunks(j.mt.id, j.items, (done) => {
        const p = Math.min(100, Math.round(((doneAll + done) / Math.max(1, totalRows)) * 100));
        pb.style.width = `${p}%`;
        pp.textContent = `${p}%`;
        pm.textContent = `[${j.mt.name}] DB 저장 중 (${formatNumber(done)}/${formatNumber(j.items.length)})`;
      });
      doneAll += j.items.length;
      await finalizeMediaUploadMeta(j.mt.id, j.mt.name, file.name, j.items.length, j.excluded);
    }

    pb.style.width = '100%';
    pp.textContent = '100%';
    const cacheHits = totalRows - approxRows;
    pm.textContent = `완료! 총 ${formatNumber(totalRows)}건 DB 반영됨 (기존 정밀좌표 자동매칭 ${formatNumber(cacheHits)}건 · 신규 변환대상 ${formatNumber(approxRows)}건)`;
    showToast(`${card.title} 엑셀 DB 반영 완료!`, 'success', 4000);
    await refreshAllData();
    if (approxRows > 0 && adminState.siteConfig?.kakaoJsKey) {
      if (confirm(`신규/변경된 주소 ${formatNumber(approxRows)}건이 추정 좌표로 저장되었습니다.\n지금 바로 카카오 정밀 좌표 변환을 실행할까요?`)) {
        switchTab('settings');
        document.getElementById('geo-media-select').value = '';
        await startBatchKakaoGeocode();
      }
    }
  } catch (err) {
    console.error(err);
    pm.textContent = `오류: ${err.message}`;
    showToast(`업로드 오류: ${err.message}`, 'error', 5000);
  }
}

// ============================================================================
// 3. 신규 매체 동적 등록 위저드 (5번·6번+ 엑셀 추후 등록용)
// ============================================================================
const MAPPING_SCHEMA = [
  { key: 'name', label: '단지명 / 현장명 *', required: true },
  { key: 'address_road', label: '도로명 주소 (대표주소)' },
  { key: 'address_jibun', label: '지번 주소 (보조)' },
  { key: 'region_sido', label: '지역1 (시/도)' },
  { key: 'region_sigungu', label: '지역2 (시/군/구)' },
  { key: 'region_dong', label: '지역3 (동/읍/면)' },
  { key: 'building_type', label: '구분 / 건물유형' },
  { key: 'households', label: '세대수' },
  { key: 'device_count', label: '설치수량 / 모니터수' },
  { key: 'unit_price_15s', label: '대당 단가 (15초)' },
  { key: 'monthly_price_15s', label: '월 금액 (15초)' },
  { key: 'monthly_price_30s', label: '월 금액 (30초)' },
  { key: 'built_year', label: '준공/입주년도' },
  { key: 'pyeong', label: '평형' },
  { key: 'remarks', label: '비고 / 광고제한사항' },
  { key: 'lat', label: '위도 (엑셀에 있을 경우)' },
  { key: 'lng', label: '경도 (엑셀에 있을 경우)' },
];

function bindNewMediaWizard() {
  const updatePreview = () => {
    const color = document.getElementById('nm-color').value;
    const text = document.getElementById('nm-text').value.trim() || 'N';
    const textColor = document.getElementById('nm-text-color').value;
    const name = document.getElementById('nm-name').value.trim() || '신규 매체';
    const pin = document.getElementById('nm-pin-preview');
    pin.style.background = color;
    pin.style.color = textColor;
    pin.querySelector('.ooh-pin-label').textContent = text;
    document.getElementById('nm-name-preview').textContent = name;
  };
  ['nm-color', 'nm-text', 'nm-text-color', 'nm-name'].forEach(id => {
    document.getElementById(id).addEventListener('input', updatePreview);
  });

  const dz = document.getElementById('nm-dropzone');
  const fi = document.getElementById('nm-file-input');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer.files[0]) loadNewMediaWorkbook(e.dataTransfer.files[0]);
  });
  fi.addEventListener('change', () => {
    if (fi.files[0]) loadNewMediaWorkbook(fi.files[0]);
  });

  document.getElementById('nm-sheet-select').addEventListener('change', renderNewMediaSheetPreview);
  document.getElementById('btn-nm-test-parse').addEventListener('click', () => {
    const res = runNewMediaPreviewParse();
    if (res) {
      document.getElementById('nm-parse-summary').innerHTML =
        `<strong style="color:var(--success);">파싱 성공!</strong> 반영 예정 <strong>${formatNumber(res.items.length)}건</strong> (제외 ${res.excluded}건) — 첫 항목: ${escapeHtml(res.items[0]?.name || '-')}`;
    }
  });
  document.getElementById('btn-nm-save-all').addEventListener('click', saveNewMediaAndUpload);
}

async function loadNewMediaWorkbook(file) {
  try {
    const buf = await file.arrayBuffer();
    adminState.newMediaWb = window.XLSX.read(buf, { type: 'array' });
    adminState.newMediaFileName = file.name;

    const sel = document.getElementById('nm-sheet-select');
    sel.innerHTML = adminState.newMediaWb.SheetNames.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');

    document.getElementById('nm-sheet-controls').classList.remove('hidden');
    document.getElementById('nm-mapping-card').classList.remove('hidden');
    renderNewMediaSheetPreview();
    showToast(`${file.name} 로드 완료 (시트 ${adminState.newMediaWb.SheetNames.length}개)`, 'success');
  } catch (err) {
    showToast(`엑셀 읽기 오류: ${err.message}`, 'error');
  }
}

function renderNewMediaSheetPreview() {
  if (!adminState.newMediaWb) return;
  const sheetName = document.getElementById('nm-sheet-select').value;
  const { columns, rows } = previewWorkbookSheet(adminState.newMediaWb, sheetName, 12);

  // 미리보기 테이블
  const wrap = document.getElementById('nm-preview-table');
  wrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr><th>행</th>${columns.map(c => `<th>${c}열</th>`).join('')}</tr>
      </thead>
      <tbody>
        ${rows.map(r => `<tr><td class="font-bold">${r._rowNum}</td>${columns.map(c => `<td>${escapeHtml(r[c] || '')}</td>`).join('')}</tr>`).join('')}
      </tbody>
    </table>
  `;

  // 컬럼 매핑 드롭다운 생성 (각 열의 1~5행 헤더 텍스트 힌트 포함)
  const colHints = {};
  for (const c of columns) {
    const hint = rows.slice(0, 6).map(r => r[c]).filter(Boolean).slice(0, 2).join(' / ');
    colHints[c] = hint ? `${c}열 (${hint.slice(0, 24)})` : `${c}열`;
  }

  const optsHtml = `<option value="">-- 미사용 --</option>` + columns.map(c => `<option value="${c}">${escapeHtml(colHints[c])}</option>`).join('');
  const fieldsEl = document.getElementById('nm-mapping-fields');
  fieldsEl.innerHTML = MAPPING_SCHEMA.map(f => `
    <div>
      <label class="field-label">${escapeHtml(f.label)}</label>
      <select class="select select-sm nm-col-map" data-field="${f.key}">${optsHtml}</select>
    </div>
  `).join('');
}

function collectNewMediaConfig() {
  const columns = {};
  document.querySelectorAll('.nm-col-map').forEach(sel => {
    if (sel.value) columns[sel.dataset.field] = sel.value;
  });
  return {
    sheetName: document.getElementById('nm-sheet-select').value,
    dataStartRow: Number(document.getElementById('nm-start-row').value) || 2,
    excludeKeywords: document.getElementById('nm-exclude-kw').value.trim(),
    excludeZeroQty: document.getElementById('nm-exclude-zero-qty').checked,
    hideDeviceCount: document.getElementById('nm-hide-qty').checked,
    stripRegionPrefix: document.getElementById('nm-strip-prefix').checked,
    columns,
  };
}

function runNewMediaPreviewParse() {
  if (!adminState.newMediaWb) {
    showToast('먼저 엑셀 파일을 업로드해 주세요.', 'warning');
    return null;
  }
  const cfg = collectNewMediaConfig();
  if (!cfg.columns.name) {
    showToast('필수 항목인 [단지명 / 현장명] 열을 지정해 주세요.', 'warning');
    return null;
  }
  const fakeType = {
    id: 0,
    code: document.getElementById('nm-code').value.trim() || `custom_${Date.now()}`,
    price_unit: document.getElementById('nm-price-unit').value,
    parser_config: cfg,
  };
  return parseCustomExcel(adminState.newMediaWb, fakeType);
}

async function saveNewMediaAndUpload() {
  const name = document.getElementById('nm-name').value.trim();
  if (!name) { showToast('매체명을 입력해 주세요.', 'warning'); return; }
  const code = (document.getElementById('nm-code').value.trim() || `custom_${Date.now()}`).toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const cfg = collectNewMediaConfig();
  if (!cfg.columns.name) { showToast('필수 항목인 [단지명 / 현장명] 열을 지정해 주세요.', 'warning'); return; }

  const btn = document.getElementById('btn-nm-save-all');
  const pw = document.getElementById('nm-progress-wrap');
  const pb = document.getElementById('nm-progress-bar');
  const pm = document.getElementById('nm-progress-msg');
  const pp = document.getElementById('nm-progress-pct');

  btn.disabled = true;
  pw.classList.remove('hidden');

  try {
    // 1. map_media_types 등록
    const { data: created, error: mtErr } = await sb.from('map_media_types').insert({
      code,
      name,
      marker_color: document.getElementById('nm-color').value,
      marker_text: document.getElementById('nm-text').value.trim() || 'N',
      marker_text_color: document.getElementById('nm-text-color').value,
      price_unit: document.getElementById('nm-price-unit').value,
      parser_preset: 'custom',
      parser_config: cfg,
      display_order: (adminState.mediaTypes.length + 1) * 10,
      is_active: true,
    }).select().single();
    if (mtErr) throw mtErr;

    // 2. 엑셀 파싱 & DB 적재
    const cache = await loadGeocodeCacheMap();
    const res = parseCustomExcel(adminState.newMediaWb, created, cache);

    await replaceMediaItemsInChunks(created.id, res.items, (done) => {
      const p = Math.min(100, Math.round((done / Math.max(1, res.items.length)) * 100));
      pb.style.width = `${p}%`;
      pp.textContent = `${p}%`;
      pm.textContent = `신규 매체 [${name}] 저장 중 (${formatNumber(done)}/${formatNumber(res.items.length)})`;
    });

    await finalizeMediaUploadMeta(created.id, name, adminState.newMediaFileName, res.items.length, res.excluded);
    showToast(`신규 매체 [${name}] (${formatNumber(res.items.length)}건) 등록 완료!`, 'success', 4500);
    await refreshAllData();
    switchSection('dashboard');
  } catch (err) {
    console.error(err);
    showToast(`등록 오류: ${err.message}`, 'error', 5000);
    pm.textContent = `오류: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ============================================================================
// 4. 매체 · 단지 데이터 관리
// ============================================================================
function renderManageMediaTable() {
  const tbody = document.getElementById('manage-media-tbody');
  tbody.innerHTML = adminState.mediaTypes.map(mt => `
    <tr>
      <td><span class="badge-pin" style="background:${mt.marker_color};color:${mt.marker_text_color};">${escapeHtml(mt.marker_text)}</span></td>
      <td><input type="text" class="input input-sm" value="${escapeHtml(mt.name)}" data-mt-name="${mt.id}" style="width:160px;" /></td>
      <td class="text-sm text-muted">${escapeHtml(mt.code)}</td>
      <td><input type="color" value="${mt.marker_color}" data-mt-color="${mt.id}" style="width:42px;height:30px;border:1px solid var(--border);border-radius:6px;" /></td>
      <td><input type="text" class="input input-sm" value="${escapeHtml(mt.marker_text)}" maxlength="3" data-mt-text="${mt.id}" style="width:64px;" /></td>
      <td><input type="checkbox" ${mt.is_active ? 'checked' : ''} data-mt-active="${mt.id}" /></td>
      <td>
        <button type="button" class="btn btn-primary btn-xs" data-mt-save="${mt.id}">저장</button>
        ${mt.parser_preset === 'custom' ? `<button type="button" class="btn btn-danger-soft btn-xs" data-mt-del="${mt.id}">삭제</button>` : ''}
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-mt-save]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.mtSave);
      const name = tbody.querySelector(`[data-mt-name="${id}"]`).value.trim();
      const marker_color = tbody.querySelector(`[data-mt-color="${id}"]`).value;
      const marker_text = tbody.querySelector(`[data-mt-text="${id}"]`).value.trim();
      const is_active = tbody.querySelector(`[data-mt-active="${id}"]`).checked;
      const { error } = await sb.from('map_media_types').update({ name, marker_color, marker_text, is_active, updated_at: new Date().toISOString() }).eq('id', id);
      if (error) showToast(error.message, 'error');
      else { showToast('매체 설정이 저장되었습니다.', 'success'); await refreshAllData(); }
    });
  });

  tbody.querySelectorAll('[data-mt-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.mtDel);
      if (!confirm('이 커스텀 매체와 소속된 모든 단지 데이터를 삭제할까요?')) return;
      const { error } = await sb.from('map_media_types').delete().eq('id', id);
      if (error) showToast(error.message, 'error');
      else { showToast('삭제되었습니다.'); await refreshAllData(); }
    });
  });
}

function populateSelects() {
  const opts = `<option value="">전체 매체</option>` + adminState.mediaTypes.map(m => `<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('');
  document.getElementById('items-filter-media').innerHTML = opts;
  document.getElementById('geo-media-select').innerHTML = opts;
  document.getElementById('btn-items-search').onclick = loadManageItems;
  const htSearchBtn = document.getElementById('btn-ht-loc-search');
  if (htSearchBtn) htSearchBtn.onclick = loadHyundaiHTLocations;
  const htSearchInput = document.getElementById('ht-loc-search');
  if (htSearchInput) htSearchInput.onkeydown = (e) => { if (e.key === 'Enter') loadHyundaiHTLocations(); };

  const photoScopeSel = document.getElementById('ph-media-scope');
  if (photoScopeSel) {
    photoScopeSel.innerHTML = `<option value="">단지 공통 (모든 매체에 표시)</option>` +
      adminState.mediaTypes.map(m => `<option value="${escapeHtml(m.code)}">${escapeHtml(m.name)} 전용</option>`).join('');
  }
  const driveBtn = document.getElementById('btn-open-drive-folder');
  if (driveBtn && adminState.siteConfig?.driveFolderUrl) {
    driveBtn.href = adminState.siteConfig.driveFolderUrl;
  }
}

async function loadHyundaiHTLocations() {
  const tbody = document.getElementById('ht-loc-tbody');
  if (!tbody) return;
  const kw = (document.getElementById('ht-loc-search')?.value || '').trim();
  tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:18px;">불러오는 중...</td></tr>`;

  const htType = adminState.mediaTypes.find(m => m.code === 'hyundai_ht');
  if (!htType) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:18px;">현대HT 매체를 찾을 수 없습니다.</td></tr>`;
    return;
  }

  let q = sb.from('map_media_items')
    .select('id, name, address_road, device_count')
    .eq('media_type_id', htType.id)
    .order('name', { ascending: true })
    .limit(300);
  if (kw) q = q.or(`name.ilike.%${kw}%,address_road.ilike.%${kw}%,region_sigungu.ilike.%${kw}%`);

  const [{ data, error }, notesIdx] = await Promise.all([q, fetchComplexNotesIndex()]);
  if (error) {
    tbody.innerHTML = `<tr><td colspan="5">${escapeHtml(error.message)}</td></tr>`;
    return;
  }
  if (!data?.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:20px;color:var(--text-muted);">조회된 현대HT 단지가 없습니다.</td></tr>`;
    return;
  }

  tbody.innerHTML = data.map(r => {
    const curLoc = getInstallLocationForItem(notesIdx, { media_code: 'hyundai_ht', name: r.name });
    return `
      <tr>
        <td class="font-bold">${escapeHtml(r.name)}</td>
        <td class="text-sm text-muted">${escapeHtml(r.address_road || '-')}</td>
        <td class="text-sm">${r.device_count ? `${r.device_count}대` : '-'}</td>
        <td>
          <input type="text" class="input input-sm" data-ht-loc-input="${r.id}" value="${escapeHtml(curLoc)}" placeholder="예: 엘리베이터 내부 / 1층 로비 게시판" />
        </td>
        <td>
          <button type="button" class="btn btn-primary btn-xs" data-ht-loc-save="${r.id}" data-ht-name="${escapeHtml(r.name)}">저장</button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-ht-loc-save]').forEach(btn => {
    const id = btn.dataset.htLocSave;
    const complexName = btn.dataset.htName;
    const input = tbody.querySelector(`[data-ht-loc-input="${id}"]`);
    const doSave = async () => {
      btn.disabled = true;
      try {
        await saveComplexInstallLocation({
          mediaCode: 'hyundai_ht',
          complexName,
          installLocation: input.value.trim(),
          user: adminState.user,
        });
        showToast(`[${complexName}] 설치위치가 저장되었습니다!`, 'success');
      } catch (err) {
        showToast(`저장 오류: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    };
    btn.addEventListener('click', doSave);
    input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
  });
}

async function loadManageItems() {
  const mid = document.getElementById('items-filter-media').value;
  const kw = document.getElementById('items-filter-kw').value.trim();
  const tbody = document.getElementById('manage-items-tbody');
  tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:18px;">조회 중...</td></tr>`;

  let q = sb.from('map_media_items')
    .select('id,media_type_id,name,address_road,address_jibun,households,device_count,monthly_price_15s,price_unit,price_text,geocode_status,install_status_label')
    .order('id', { ascending: false })
    .limit(100);
  if (mid) q = q.eq('media_type_id', Number(mid));
  if (kw) q = q.or(`name.ilike.%${kw}%,address_road.ilike.%${kw}%,region_sigungu.ilike.%${kw}%`);

  const { data, error } = await q;
  if (error) { tbody.innerHTML = `<tr><td colspan="8">${escapeHtml(error.message)}</td></tr>`; return; }

  const mtMap = new Map(adminState.mediaTypes.map(m => [m.id, m]));
  if (!data?.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:20px;color:var(--text-muted);">조회된 데이터가 없습니다.</td></tr>`;
    return;
  }

  tbody.innerHTML = data.map(r => {
    const mt = mtMap.get(r.media_type_id);
    const priceStr = r.price_text ? '옵션별' : (r.monthly_price_15s ? `${formatNumber(r.monthly_price_15s)}원/${r.price_unit}` : '-');
    return `
      <tr>
        <td class="text-sm text-muted">${r.id}</td>
        <td><span class="badge-pin" style="background:${mt?.marker_color || '#333'};color:${mt?.marker_text_color || '#fff'};">${escapeHtml(mt?.marker_text || '?')}</span></td>
        <td class="font-bold">${escapeHtml(r.name)} ${r.install_status_label ? `<span class="badge badge-scheduled">${escapeHtml(r.install_status_label)}</span>` : ''}</td>
        <td class="text-sm">${escapeHtml(r.address_road || r.address_jibun || '-')}</td>
        <td class="text-sm">${r.households ? `${formatNumber(r.households)}세대` : '-'} / ${r.device_count !== null ? `${r.device_count}대` : '비노출'}</td>
        <td class="text-sm font-bold">${escapeHtml(priceStr)}</td>
        <td>${r.geocode_status === 'exact' ? '<span class="badge badge-success">정밀</span>' : '<span class="badge badge-neutral">추정</span>'}</td>
        <td><button type="button" class="btn btn-danger-soft btn-xs" data-del-item="${r.id}">삭제</button></td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-del-item]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.delItem);
      if (!confirm(`단지 ID ${id} 항목을 삭제할까요?`)) return;
      const { error: de } = await sb.from('map_media_items').delete().eq('id', id);
      if (de) showToast(de.message, 'error');
      else { showToast('삭제되었습니다.'); loadManageItems(); }
    });
  });
}

// ============================================================================
// 5. 사이트 설정 & 카카오 일괄 정밀 좌표 변환
// ============================================================================
function fillSettingsForm() {
  const c = adminState.siteConfig || {};
  document.getElementById('set-site-name').value = c.siteName || '애드맵 (AdMap)';
  document.getElementById('set-subtitle').value = c.subtitle || '아파트·빌딩 옥외광고 매체 지도';
  const compEl = document.getElementById('set-company-name');
  if (compEl) compEl.value = c.companyName || '루미노미디어';
  const phoneEl = document.getElementById('set-contact-phone');
  if (phoneEl) phoneEl.value = c.contactPhone || '1566-5872';
  document.getElementById('set-kakao-key').value = c.kakaoJsKey || '';
  const driveInput = document.getElementById('set-drive-folder');
  if (driveInput) driveInput.value = c.driveFolderUrl || '';
  document.getElementById('set-lat').value = c.defaultLat || 37.5012;
  document.getElementById('set-lng').value = c.defaultLng || 127.0396;
}

function bindSettingsEvents() {
  document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const value = {
      ...(adminState.siteConfig || {}),
      siteName: document.getElementById('set-site-name').value.trim() || '애드맵 (AdMap)',
      subtitle: document.getElementById('set-subtitle').value.trim(),
      companyName: document.getElementById('set-company-name')?.value.trim() || '루미노미디어',
      contactPhone: document.getElementById('set-contact-phone')?.value.trim() || '1566-5872',
      kakaoJsKey: document.getElementById('set-kakao-key').value.trim(),
      driveFolderUrl: document.getElementById('set-drive-folder')?.value.trim() || '',
      defaultLat: Number(document.getElementById('set-lat').value) || 37.5012,
      defaultLng: Number(document.getElementById('set-lng').value) || 127.0396,
      defaultZoom: 13,
    };
    const { error } = await sb.from('map_app_settings').upsert({
      key: 'site_config',
      value,
      updated_at: new Date().toISOString(),
    });
    if (error) showToast(`저장 실패: ${error.message}`, 'error');
    else {
      adminState.siteConfig = value;
      showToast('설정이 저장되었습니다! 메인 지도 페이지에 즉시 반영됩니다.', 'success');
      await refreshAllData();
    }
  });

  document.getElementById('btn-start-geocode').addEventListener('click', startBatchKakaoGeocode);
  document.getElementById('btn-stop-geocode').addEventListener('click', () => {
    adminState.geocodeRunning = false;
  });
}

function loadKakaoServices(appKey) {
  return new Promise((resolve, reject) => {
    if (window.kakao?.maps?.services) { resolve(); return; }
    const s = document.createElement('script');
    s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(appKey)}&libraries=services&autoload=false`;
    s.onload = () => window.kakao.maps.load(() => resolve());
    s.onerror = () => reject(new Error('카카오 SDK 로드 실패 — 키 및 도메인 등록을 확인하세요.'));
    document.head.appendChild(s);
  });
}

function cleanAddrForKakao(addr) {
  if (!addr) return '';
  return String(addr)
    .replace(/\(.*?\)/g, ' ')
    .replace(/\[.*?\]/g, ' ')
    .replace(/,.*$/, '')
    .replace(/\s+\d+동.*$/, '')
    .replace(/\s+외\s+\d+필지.*$/, '')
    .replace(/전남광주통합특별시/g, '광주광역시')
    .replace(/인천광역시\s+(검단구|서해구)/g, '인천광역시 서구')
    .replace(/인천광역시\s+영종구/g, '인천광역시 중구')
    .replace(/경기도\s+화성시\s+(동탄구|만세구|효행구|병점구)/g, '경기도 화성시')
    .replace(/안양동안구/g, '안양시 동안구')
    .replace(/안양만안구/g, '안양시 만안구')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchAllPendingGeocodeItems(mediaTypeId) {
  const all = [];
  const pageSize = 1000;
  let from = 0;
  while (true) {
    let q = sb.from('map_media_items')
      .select('id, media_type_id, name, region_sido, region_sigungu, address_road, address_jibun')
      .neq('geocode_status', 'exact')
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (mediaTypeId) q = q.eq('media_type_id', Number(mediaTypeId));
    const { data, error } = await q;
    if (error) throw error;
    if (!data || !data.length) break;
    all.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

async function startBatchKakaoGeocode() {
  const key = (adminState.siteConfig?.kakaoJsKey || '').trim();
  if (!key) {
    showToast('먼저 위 설정에서 카카오 JavaScript API 키를 입력하고 저장해 주세요.', 'warning', 4500);
    return;
  }

  const startBtn = document.getElementById('btn-start-geocode');
  const stopBtn = document.getElementById('btn-stop-geocode');
  const pw = document.getElementById('geo-progress-wrap');
  const pb = document.getElementById('geo-progress-bar');
  const pm = document.getElementById('geo-progress-msg');
  const pp = document.getElementById('geo-progress-pct');

  startBtn.disabled = true;
  stopBtn.classList.remove('hidden');
  pw.classList.remove('hidden');
  adminState.geocodeRunning = true;

  try {
    // 0. DB가 비어 있으면 먼저 초기 4개 엑셀(9,702건) 자동 적재 안내
    const { count: dbCount } = await sb.from('map_media_items').select('id', { count: 'exact', head: true });
    if (!dbCount || dbCount === 0) {
      pm.textContent = 'Supabase DB가 비어 있습니다. 대시보드에서 [Supabase DB 일괄 적재 실행]을 먼저 실행해 주세요.';
      showToast('먼저 대시보드에서 초기 9,702건을 Supabase DB에 적재해 주세요.', 'warning', 5000);
      return;
    }

    pm.textContent = '카카오 지도 서비스 로드 중...';
    await loadKakaoServices(key);
    const geocoder = new window.kakao.maps.services.Geocoder();
    const places = new window.kakao.maps.services.Places();

    pm.textContent = '정밀 좌표 미변환 단지 및 캐시 불러오는 중...';
    const mid = document.getElementById('geo-media-select').value;
    const [targets, existingCache] = await Promise.all([
      fetchAllPendingGeocodeItems(mid),
      loadGeocodeCacheMap(),
    ]);

    if (!targets.length) {
      pb.style.width = '100%';
      pp.textContent = '100%';
      pm.textContent = '모든 단지의 정밀 좌표 변환이 이미 완료되었습니다!';
      showToast('모든 단지가 이미 정밀 좌표 상태입니다.', 'success');
      return;
    }

    // 동일 주소/단지 그룹핑 (중복 API 호출 제거 → 2배 이상 속도 향상)
    const groups = new Map();
    for (const item of targets) {
      const roadClean = cleanAddrForKakao(item.address_road);
      const jibunClean = cleanAddrForKakao(item.address_jibun);
      const gKey = roadClean || jibunClean || `${item.region_sido || ''}|${item.region_sigungu || ''}|${item.name.replace(/_L$/i, '')}`;
      if (!groups.has(gKey)) {
        groups.set(gKey, {
          key: gKey,
          roadClean,
          jibunClean,
          sample: item,
          ids: [],
        });
      }
      groups.get(gKey).ids.push(item.id);
    }

    const groupList = [...groups.values()];
    const totalGroups = groupList.length;
    const totalRows = targets.length;
    pm.textContent = `총 ${formatNumber(totalRows)}건 (고유 주소 ${formatNumber(totalGroups)}개) 고속 변환 시작...`;

    const geocodeGroup = (g) => new Promise((resolve) => {
      // 1) 기존 캐시 즉시 히트
      if (g.roadClean && existingCache.has(g.roadClean)) {
        const c = existingCache.get(g.roadClean);
        resolve({ lat: c.lat, lng: c.lng, cached: true });
        return;
      }
      if (g.sample.address_road && existingCache.has(g.sample.address_road)) {
        const c = existingCache.get(g.sample.address_road);
        resolve({ lat: c.lat, lng: c.lng, cached: true });
        return;
      }

      const item = g.sample;
      const cleanName = item.name.replace(/_L$/i, '').replace(/\(.*?\)/g, '').trim();

      const extractMeta = (r) => {
        const a = r.road_address || r.address;
        return {
          lat: Number(r.y),
          lng: Number(r.x),
          sido: a?.region_1depth_name || null,
          sigungu: a?.region_2depth_name || null,
          dong: a?.region_3depth_name || null,
        };
      };

      const step4SidoKeyword = () => {
        const kw = `${item.region_sido || ''} ${cleanName}`.trim();
        if (!kw) { resolve(null); return; }
        places.keywordSearch(kw, (res, st) => {
          if (st === window.kakao.maps.services.Status.OK && res.length) {
            resolve({ lat: Number(res[0].y), lng: Number(res[0].x) });
          } else {
            resolve(null);
          }
        });
      };

      const step3SigunguKeyword = () => {
        const kw = `${item.region_sigungu || ''} ${cleanName}`.trim();
        if (!kw || kw === cleanName) { step4SidoKeyword(); return; }
        places.keywordSearch(kw, (res, st) => {
          if (st === window.kakao.maps.services.Status.OK && res.length) {
            resolve({ lat: Number(res[0].y), lng: Number(res[0].x) });
          } else {
            step4SidoKeyword();
          }
        });
      };

      const step2Jibun = () => {
        if (!g.jibunClean || g.jibunClean === g.roadClean) { step3SigunguKeyword(); return; }
        geocoder.addressSearch(g.jibunClean, (res, st) => {
          if (st === window.kakao.maps.services.Status.OK && res.length) {
            resolve(extractMeta(res[0]));
          } else {
            // 아파트명 등 뒤쪽 문자열 제거 후 순수 번지 주소로 재시도
            const pureJibun = g.jibunClean.replace(/^(.*\s(?:산\s*)?\d+(?:-\d+)?)\s+.*$/, '$1');
            if (pureJibun && pureJibun !== g.jibunClean) {
              geocoder.addressSearch(pureJibun, (r2, s2) => {
                if (s2 === window.kakao.maps.services.Status.OK && r2.length) resolve(extractMeta(r2[0]));
                else step3SigunguKeyword();
              });
            } else {
              step3SigunguKeyword();
            }
          }
        });
      };

      if (!g.roadClean) { step2Jibun(); return; }
      geocoder.addressSearch(g.roadClean, (res, st) => {
        if (st === window.kakao.maps.services.Status.OK && res.length) {
          resolve(extractMeta(res[0]));
        } else {
          // 도로명 뒤 아파트명/건물명 제거 후 재시도
          const pureRoad = g.roadClean.replace(/^(.*(?:로|길|대로)(?:\d*번길)?\s+\d+(?:-\d+)?)\s+.*$/, '$1');
          if (pureRoad && pureRoad !== g.roadClean) {
            geocoder.addressSearch(pureRoad, (r2, s2) => {
              if (s2 === window.kakao.maps.services.Status.OK && r2.length) resolve(extractMeta(r2[0]));
              else step2Jibun();
            });
          } else {
            step2Jibun();
          }
        }
      });
    });

    // 배치 버퍼 플러시 (100건씩 RPC 일괄 업데이트!)
    let pendingItemUpdates = [];
    let pendingCacheUpserts = [];
    const flushBuffers = async (force = false) => {
      if (!force && pendingItemUpdates.length < 100) return;
      if (pendingItemUpdates.length) {
        const batch = pendingItemUpdates.splice(0, pendingItemUpdates.length);
        const { error: rpcErr } = await sb.rpc('map_admin_batch_update_coords', { p_updates: batch });
        if (rpcErr) console.warn('배치 좌표 업데이트 오류:', rpcErr);
      }
      if (pendingCacheUpserts.length) {
        const dedup = new Map();
        for (const c of pendingCacheUpserts.splice(0, pendingCacheUpserts.length)) {
          dedup.set(c.address_key, c);
        }
        await sb.from('map_geocode_cache').upsert([...dedup.values()], { onConflict: 'address_key' });
      }
    };

    // 6-병렬 고속 워커 풀
    let cursor = 0;
    let doneGroups = 0;
    let successRows = 0;
    let failedGroups = 0;
    const startedAt = Date.now();
    const concurrency = 6;

    const worker = async () => {
      while (adminState.geocodeRunning) {
        const idx = cursor++;
        if (idx >= totalGroups) break;
        const g = groupList[idx];
        const coord = await geocodeGroup(g);
        if (coord && Number.isFinite(coord.lat) && Number.isFinite(coord.lng)) {
          for (const id of g.ids) {
            pendingItemUpdates.push({
              id,
              lat: coord.lat,
              lng: coord.lng,
              status: 'exact',
              sido: coord.sido || null,
              sigungu: coord.sigungu || null,
              dong: coord.dong || null,
            });
          }
          if (!coord.cached && (g.roadClean || g.sample.address_road)) {
            pendingCacheUpserts.push({
              address_key: g.roadClean || g.sample.address_road,
              lat: coord.lat,
              lng: coord.lng,
              sido: coord.sido || null,
              sigungu: coord.sigungu || null,
              dong: coord.dong || null,
              source: 'kakao',
              updated_at: new Date().toISOString(),
            });
          }
          successRows += g.ids.length;
        } else {
          failedGroups++;
        }

        doneGroups++;
        if (doneGroups % 25 === 0 || doneGroups === totalGroups) {
          await flushBuffers(false);
          const p = Math.min(100, Math.round((doneGroups / totalGroups) * 100));
          const elapsedSec = Math.max(1, (Date.now() - startedAt) / 1000);
          const rate = doneGroups / elapsedSec;
          const etaSec = Math.round((totalGroups - doneGroups) / Math.max(0.1, rate));
          pb.style.width = `${p}%`;
          pp.textContent = `${p}%`;
          pm.textContent = `변환 중 ${formatNumber(doneGroups)}/${formatNumber(totalGroups)} 주소 (단지 ${formatNumber(successRows)}건 성공 · 실패 ${failedGroups} · 약 ${etaSec}초 남음)`;
        }
        await new Promise(r => setTimeout(r, 35));
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await flushBuffers(true);

    const statusMsg = adminState.geocodeRunning
      ? `완료! 총 ${formatNumber(successRows)}건 정밀 좌표 매핑 완료 (미매칭 주소 ${failedGroups}건)`
      : `일시 중지됨: 지금까지 ${formatNumber(successRows)}건 저장 완료 (다시 시작하면 이어서 변환됩니다)`;
    pm.textContent = statusMsg;
    showToast(statusMsg, 'success', 5000);
    await refreshAllData();
  } catch (err) {
    console.error(err);
    pm.textContent = `오류: ${err.message}`;
    showToast(err.message, 'error', 5000);
  } finally {
    adminState.geocodeRunning = false;
    startBtn.disabled = false;
    stopBtn.classList.add('hidden');
  }
}

// ============================================================================
// 6. 단지별 설치 사진 관리 (Google Drive 전용 · 엑셀 갱신 시 영구 유지)
// ============================================================================
async function updatePhotoGDriveStatus() {
  const badge = document.getElementById('ph-gdrive-badge');
  if (!badge) return false;
  badge.className = 'badge badge-neutral';
  badge.textContent = '관리자 구글 드라이브 연결 확인 중...';
  const status = await checkAdminDriveUploadStatus();
  if (status.adminDriveReady) {
    badge.className = 'badge badge-success';
    badge.textContent = '● 관리자 구글 드라이브 연결됨 (전 계정 자동 저장 가능)';
    return true;
  }
  const gd = window.LuminosGDrive;
  if (gd && (await gd.ensureToken(sb))) {
    badge.className = 'badge badge-success';
    badge.textContent = '● 브라우저 드라이브 연결됨 (관리자 업로드 가능)';
    return true;
  }
  badge.className = 'badge badge-scheduled';
  badge.textContent = '○ 관리자 구글 드라이브 미연결 (CRM에서 1회 연결 필요)';
  return false;
}

function bindPhotoManagerEvents() {
  let selectedFiles = [];

  // 등록 방식 탭 전환 (웹 직접 업로드 / 링크 등록)
  const setPhotoMode = (mode) => {
    const isUpload = mode === 'upload';
    document.getElementById('btn-ph-mode-upload').className = `btn btn-sm ${isUpload ? 'btn-primary' : 'btn-outline'}`;
    document.getElementById('btn-ph-mode-link').className = `btn btn-sm ${isUpload ? 'btn-outline' : 'btn-primary'}`;
    const upPanel = document.getElementById('ph-upload-panel');
    const linkForm = document.getElementById('photo-add-form');
    if (upPanel) upPanel.style.display = isUpload ? 'block' : 'none';
    if (linkForm) {
      linkForm.classList.toggle('hidden', isUpload);
      linkForm.style.display = isUpload ? 'none' : 'flex';
    }
  };
  document.getElementById('btn-ph-mode-upload')?.addEventListener('click', () => setPhotoMode('upload'));
  document.getElementById('btn-ph-mode-link')?.addEventListener('click', () => setPhotoMode('link'));
  document.getElementById('btn-ph-check-drive')?.addEventListener('click', async () => {
    const ok = await updatePhotoGDriveStatus();
    showToast(ok ? '구글 드라이브 연결이 확인되었습니다!' : '아직 구글 드라이브 권한이 연결되지 않았습니다. CRM 설정에서 연결해 주세요.', ok ? 'success' : 'warning');
  });

  // 파일 미리보기 렌더링
  const renderSelectedFiles = () => {
    const grid = document.getElementById('ph-file-preview-grid');
    if (!grid) return;
    if (!selectedFiles.length) {
      grid.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }
    grid.classList.remove('hidden');
    grid.style.display = 'flex';
    grid.innerHTML = selectedFiles.map((file, idx) => {
      const objUrl = URL.createObjectURL(file);
      const sizeKb = Math.round(file.size / 1024);
      const sizeLbl = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)}MB` : `${sizeKb}KB`;
      return `
        <div class="photo-file-chip">
          <img src="${objUrl}" alt="${escapeHtml(file.name)}" />
          <button type="button" class="chip-del" data-rm-file="${idx}" title="제외">✕</button>
          <div class="text-sm text-muted" style="font-size:10.5px;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(file.name)}</div>
          <div style="font-size:10px;color:#64748b;">${sizeLbl}</div>
        </div>
      `;
    }).join('');
    grid.querySelectorAll('[data-rm-file]').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedFiles.splice(Number(btn.dataset.rmFile), 1);
        renderSelectedFiles();
      });
    });
  };

  const addFiles = (fileList) => {
    const imgs = Array.from(fileList || []).filter(f => f && f.type && f.type.startsWith('image/'));
    if (!imgs.length) {
      showToast('이미지 파일(JPG, PNG, WEBP 등)만 선택할 수 있습니다.', 'warning');
      return;
    }
    selectedFiles.push(...imgs);
    renderSelectedFiles();
  };

  const dropzone = document.getElementById('ph-dropzone');
  const fileInput = document.getElementById('ph-file-input');
  document.getElementById('btn-ph-pick-files')?.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput?.click();
  });
  dropzone?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });
  dropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    addFiles(e.dataTransfer?.files);
  });

  document.getElementById('btn-ph-clear-files')?.addEventListener('click', () => {
    selectedFiles = [];
    renderSelectedFiles();
  });

  // 웹 직접 업로드 → Google Drive에만 저장 + DB 메타데이터 연결
  document.getElementById('btn-ph-upload-save')?.addEventListener('click', async () => {
    const complexName = document.getElementById('ph-complex-name').value.trim();
    const mediaCode = document.getElementById('ph-media-scope').value || null;
    const caption = document.getElementById('ph-caption').value.trim() || null;

    if (!complexName) {
      showToast('먼저 단지명을 입력해 주세요.', 'warning');
      document.getElementById('ph-complex-name').focus();
      return;
    }
    if (!selectedFiles.length) {
      showToast('업로드할 사진 파일을 먼저 선택해 주세요.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-ph-upload-save');
    const pw = document.getElementById('ph-upload-progress-wrap');
    const pb = document.getElementById('ph-upload-progress-bar');
    const pm = document.getElementById('ph-upload-progress-msg');
    const pp = document.getElementById('ph-upload-progress-pct');

    btn.disabled = true;
    pw.classList.remove('hidden');
    pb.style.width = '5%';
    pp.textContent = '5%';
    pm.textContent = '구글 드라이브 연결 확인 중...';

    const optimize = document.getElementById('ph-opt-resize')?.checked !== false;
    const autoEnhance = document.getElementById('ph-opt-enhance')?.checked !== false;
    try {
      const { inserted, nonPublicCount, stats } = await uploadComplexPhotoFiles({
        files: selectedFiles,
        complexName,
        mediaCode,
        caption,
        user: adminState.user,
        isAdmin: true,
        optimize,
        maxWidth: 1920,
        autoEnhance,
        onProgress: (done, total, fname) => {
          const pct = Math.min(100, Math.round((done / Math.max(1, total)) * 100));
          pb.style.width = `${Math.max(5, pct)}%`;
          pp.textContent = `${pct}%`;
          pm.textContent = done < total ? `처리 중 (${done + 1}/${total}): ${fname}` : `완료! 총 ${total}장 저장됨 (모든 계정 공유)`;
        },
      });
      await updatePhotoGDriveStatus();
      const fmtMb = (b) => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(1)}MB` : `${Math.round(b / 1024)}KB`;
      const optNote = stats?.optimized && stats.totalOrigBytes > 0
        ? ` · ${fmtMb(stats.totalOrigBytes)}→${fmtMb(stats.totalOutBytes)}(1920px${stats.enhancedCount ? `, 밝기보정 ${stats.enhancedCount}장` : ''})`
        : '';
      const extraNote = nonPublicCount > 0 ? ` (참고: ${nonPublicCount}장은 드라이브 폴더 공유 설정을 확인해 주세요)` : '';
      showToast(`${complexName} 사진 ${inserted.length}장 저장 완료${optNote}${extraNote}`, 'success', 5500);
      selectedFiles = [];
      renderSelectedFiles();
      document.getElementById('ph-caption').value = '';
      await loadPhotoList();
    } catch (err) {
      if (err.message === 'ADMIN_DRIVE_NOT_CONNECTED' || err.message === 'GDRIVE_NOT_CONNECTED') {
        pm.textContent = '관리자 구글 드라이브 권한 연결이 필요합니다.';
        const openCrm = confirm(
          '웹에서 직접 사진을 올려 관리자 구글 드라이브에 저장하려면 관리자가 Google Drive 권한을 1회 연결해야 합니다.\n\n' +
          '• [확인]을 누르면 루미노미디어 CRM 설정 화면으로 이동합니다. 연결 후에는 모든 개인 계정에서도 사진이 관리자 드라이브로 자동 저장됩니다.\n' +
          '• 또는 [🔗 구글 드라이브 링크로 등록] 탭으로 바로 등록할 수도 있습니다.'
        );
        if (openCrm) window.open('https://cheol7272.github.io/adflow-crm/#settings', '_blank', 'noopener');
      } else {
        pm.textContent = `오류: ${err.message}`;
        showToast(`업로드 오류: ${err.message}`, 'error', 5000);
      }
    } finally {
      btn.disabled = false;
    }
  });

  // 단지명 입력 시 자동완성 후보 조회 (DB + 번들)
  let acTimer = null;
  document.getElementById('ph-complex-name')?.addEventListener('input', (e) => {
    const val = e.target.value.trim();
    clearTimeout(acTimer);
    if (val.length < 2) return;
    acTimer = setTimeout(async () => {
      const { data } = await sb
        .from('map_media_items')
        .select('name')
        .ilike('name', `%${val}%`)
        .limit(20);
      const dl = document.getElementById('ph-complex-datalist');
      if (dl && data) {
        const uniq = [...new Set(data.map(r => r.name))];
        dl.innerHTML = uniq.map(n => `<option value="${escapeHtml(n)}"></option>`).join('');
      }
    }, 220);
  });

  // 미리보기 버튼
  document.getElementById('btn-ph-preview')?.addEventListener('click', () => {
    const raw = document.getElementById('ph-drive-urls').value.trim();
    const box = document.getElementById('ph-live-preview');
    const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const ids = lines.map(extractDriveFileId).filter(Boolean);
    if (!ids.length) {
      showToast('유효한 구글 드라이브 링크 또는 파일 ID를 입력해 주세요.', 'warning');
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = ids.map((fid, i) => {
      const u = getDriveImageUrls(fid);
      return `
        <div style="width:120px;text-align:center;">
          <img src="${u.thumb}" alt="미리보기 ${i + 1}" style="width:120px;height:86px;object-fit:cover;border-radius:8px;border:1px solid var(--border);background:#e2e8f0;"
               onerror="this.src='${u.fallback}';this.onerror=null;" />
          <div class="text-sm text-muted" style="font-size:11px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${fid.slice(0, 12)}...</div>
        </div>
      `;
    }).join('');
  });

  // 단건 / 다중 링크 저장
  document.getElementById('photo-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const complexName = document.getElementById('ph-complex-name').value.trim();
    const mediaCode = document.getElementById('ph-media-scope').value || null;
    const caption = document.getElementById('ph-caption').value.trim() || null;
    const lines = document.getElementById('ph-drive-urls').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

    const complexKey = normalizeComplexKey(complexName);
    if (!complexKey) { showToast('단지명을 입력해 주세요.', 'warning'); return; }

    const rows = [];
    for (let i = 0; i < lines.length; i++) {
      const fid = extractDriveFileId(lines[i]);
      if (!fid) continue;
      rows.push({
        complex_key: complexKey,
        complex_name: complexName,
        media_code: mediaCode,
        drive_file_id: fid,
        drive_url: lines[i].startsWith('http') ? lines[i] : `https://drive.google.com/file/d/${fid}/view`,
        caption,
        sort_order: i,
        uploaded_by: adminState.user?.id || null,
        uploaded_by_email: adminState.user?.email || null,
      });
    }

    if (!rows.length) {
      showToast('유효한 구글 드라이브 공유 링크를 1개 이상 입력해 주세요.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-ph-save');
    btn.disabled = true;
    try {
      const { error } = await sb.from('map_complex_photos').insert(rows);
      if (error) throw error;
      showToast(`${complexName} 설치 사진 ${rows.length}장이 저장되었습니다!`, 'success');
      document.getElementById('ph-drive-urls').value = '';
      document.getElementById('ph-caption').value = '';
      document.getElementById('ph-live-preview').classList.add('hidden');
      await loadPhotoList();
    } catch (err) {
      showToast(`저장 오류: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // 엑셀/CSV 대량 매핑 파일 불러오기
  const bulkInput = document.getElementById('ph-bulk-excel');
  document.getElementById('btn-ph-bulk-excel')?.addEventListener('click', () => bulkInput.click());
  bulkInput?.addEventListener('change', async () => {
    const file = bulkInput.files[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const wb = window.XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1 });
      const lines = [];
      for (const r of rows) {
        if (!r || r.length < 2) continue;
        const name = String(r[0] || '').trim();
        const url = String(r[1] || '').trim();
        if (!extractDriveFileId(url)) continue; // 헤더 행 자동 스킵
        const cap = String(r[2] || '').trim();
        const code = String(r[3] || '').trim();
        lines.push([name, url, cap, code].filter((v, idx) => idx < 2 || v).join(', '));
      }
      document.getElementById('ph-bulk-text').value = lines.join('\n');
      showToast(`${lines.length}건의 사진 링크를 불러왔습니다. [일괄 등록 실행]을 눌러 저장하세요.`, 'success');
    } catch (err) {
      showToast(`파일 읽기 오류: ${err.message}`, 'error');
    } finally {
      bulkInput.value = '';
    }
  });

  // 다건 일괄 등록 저장
  document.getElementById('btn-ph-bulk-save')?.addEventListener('click', async () => {
    const raw = document.getElementById('ph-bulk-text').value.trim();
    if (!raw) { showToast('등록할 내용을 입력하거나 엑셀 파일을 불러와 주세요.', 'warning'); return; }

    const validCodes = new Set(adminState.mediaTypes.map(m => m.code));
    const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const inserts = [];

    for (const line of lines) {
      const parts = line.includes('\t') ? line.split('\t') : line.split(',');
      if (parts.length < 2) continue;
      const complexName = parts[0].trim();
      const url = parts[1].trim();
      const fid = extractDriveFileId(url);
      const complexKey = normalizeComplexKey(complexName);
      if (!complexKey || !fid) continue;
      const caption = (parts[2] || '').trim() || null;
      const rawCode = (parts[3] || '').trim();
      const mediaCode = validCodes.has(rawCode) ? rawCode : null;

      inserts.push({
        complex_key: complexKey,
        complex_name: complexName,
        media_code: mediaCode,
        drive_file_id: fid,
        drive_url: url.startsWith('http') ? url : `https://drive.google.com/file/d/${fid}/view`,
        caption,
        uploaded_by: adminState.user?.id || null,
        uploaded_by_email: adminState.user?.email || null,
      });
    }

    if (!inserts.length) {
      showToast('유효한 행이 없습니다. (형식: 단지명, 구글드라이브링크)', 'warning');
      return;
    }

    const { error } = await sb.from('map_complex_photos').insert(inserts);
    if (error) {
      showToast(`일괄 등록 오류: ${error.message}`, 'error');
    } else {
      showToast(`총 ${inserts.length}장의 설치 사진이 일괄 등록되었습니다!`, 'success');
      document.getElementById('ph-bulk-text').value = '';
      await loadPhotoList();
    }
  });

  document.getElementById('btn-ph-refresh')?.addEventListener('click', loadPhotoList);
  document.getElementById('ph-search-kw')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadPhotoList();
  });
}

async function loadPhotoList() {
  const kw = (document.getElementById('ph-search-kw')?.value || '').trim();
  const tbody = document.getElementById('ph-list-tbody');
  if (!tbody) return;
  tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:18px;">불러오는 중...</td></tr>`;

  let q = sb.from('map_complex_photos').select('*', { count: 'exact' }).order('created_at', { ascending: false }).limit(100);
  if (kw) q = q.or(`complex_name.ilike.%${kw}%,caption.ilike.%${kw}%,complex_key.ilike.%${kw}%`);

  const { data, count, error } = await q;
  if (error) {
    tbody.innerHTML = `<tr><td colspan="7">${escapeHtml(error.message)}</td></tr>`;
    return;
  }

  const cntEl = document.getElementById('ph-total-count');
  if (cntEl) cntEl.textContent = formatNumber(count || 0);

  if (!data?.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:22px;color:var(--text-muted);">등록된 설치 사진이 없습니다. 위 양식에서 구글 드라이브 링크를 추가해 보세요.</td></tr>`;
    return;
  }

  const mtByCode = new Map(adminState.mediaTypes.map(m => [m.code, m]));
  tbody.innerHTML = data.map(p => {
    const u = getDriveImageUrls(p.drive_file_id);
    const mt = p.media_code ? mtByCode.get(p.media_code) : null;
    const scopeBadge = mt
      ? `<span class="badge-pin" style="background:${mt.marker_color};color:${mt.marker_text_color};">${escapeHtml(mt.marker_text)}</span> ${escapeHtml(mt.name)}`
      : `<span class="badge badge-success">단지 공통</span>`;
    return `
      <tr>
        <td>
          <a href="${u.viewUrl}" target="_blank" rel="noopener">
            <img src="${u.thumb}" alt="" style="width:68px;height:48px;object-fit:cover;border-radius:6px;border:1px solid var(--border);background:#f1f5f9;"
                 onerror="this.src='${u.fallback}';this.onerror=null;" />
          </a>
        </td>
        <td>
          <div class="font-bold">${escapeHtml(p.complex_name)}</div>
          <div class="text-sm text-muted">매칭키: ${escapeHtml(p.complex_key)}</div>
        </td>
        <td>${scopeBadge}</td>
        <td class="text-sm">${escapeHtml(p.caption || '-')}${p.uploaded_by_email ? `<div class="text-muted" style="font-size:11px;">등록: ${escapeHtml(p.uploaded_by_email)}</div>` : ''}</td>
        <td class="text-sm"><a href="${u.viewUrl}" target="_blank" rel="noopener" style="color:var(--primary);text-decoration:underline;">원본 열기 ↗</a></td>
        <td class="text-sm text-muted">${new Date(p.created_at).toLocaleDateString('ko-KR')}</td>
        <td><button type="button" class="btn btn-danger-soft btn-xs" data-del-photo="${p.id}">삭제</button></td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-del-photo]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.delPhoto);
      if (!confirm('이 설치 사진 연결을 삭제할까요? (구글 드라이브 원본 파일은 삭제되지 않습니다)')) return;
      const { error: de } = await sb.from('map_complex_photos').delete().eq('id', id);
      if (de) showToast(de.message, 'error');
      else { showToast('사진 연결이 삭제되었습니다.'); loadPhotoList(); }
    });
  });
}

init();
