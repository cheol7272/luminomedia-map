import { normalizeSido, sanitizeAddress, inferApproxCoord } from './korea-coords.js';

// Excel 셀 값 정제 유틸
function cleanText(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s || s === '-' || /^#(REF|N\/A|VALUE|DIV\/0|NAME\?)!?$/i.test(s)) return null;
  return s;
}

function parseIntOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && !Number.isNaN(v)) return Math.round(v);
  const s = String(v).trim().replace(/,/g, '').replace(/(세대|대|명)$/g, '');
  if (!s || s === '-' || s.startsWith('#')) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function parseNumOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && !Number.isNaN(v)) return Math.round(v);
  const s = String(v).trim().replace(/,/g, '').replace(/원$/g, '');
  if (!s || s === '-' || s.startsWith('#')) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : null;
}

// 시트에서 셀 값 읽기 (세로 병합 셀 값 자동 전파 지원)
function sheetToRowsMap(ws) {
  const rows = new Map();
  if (!ws || !ws['!ref']) return rows;
  const range = window.XLSX.utils.decode_range(ws['!ref']);

  // 병합 셀 세로 전파 맵 구축
  const mergeFill = new Map();
  if (Array.isArray(ws['!merges'])) {
    for (const m of ws['!merges']) {
      if (m.s.c === m.e.c && m.e.r > m.s.r) {
        const topAddr = window.XLSX.utils.encode_cell({ r: m.s.r, c: m.s.c });
        const topCell = ws[topAddr];
        if (topCell && topCell.v !== undefined) {
          for (let r = m.s.r + 1; r <= m.e.r; r++) {
            mergeFill.set(`${r}_${m.s.c}`, topCell.v);
          }
        }
      }
    }
  }

  for (let r = range.s.r; r <= range.e.r; r++) {
    const rowObj = {};
    let hasAny = false;
    for (let c = range.s.c; c <= range.e.c; c++) {
      const colLetter = window.XLSX.utils.encode_col(c);
      const cellAddr = window.XLSX.utils.encode_cell({ r, c });
      const cell = ws[cellAddr];
      let val = cell ? (cell.t === 'e' ? null : cell.v) : undefined;
      if ((val === undefined || val === null || val === '') && mergeFill.has(`${r}_${c}`)) {
        val = mergeFill.get(`${r}_${c}`);
      }
      if (val !== undefined && val !== null && val !== '') {
        rowObj[colLetter] = val;
        hasAny = true;
      }
    }
    if (hasAny) rows.set(r + 1, rowObj); // 1-based Excel row index
  }
  return rows;
}

// 1. 미디어믿 파서 (설치 리스트 시트만, 합계0/리모델링 제외, 만첨/구좌 무시)
export function parseMediaMeet(wb, mediaTypeId, geocodeCache = new Map()) {
  const sheetName = wb.SheetNames.find(n => n.includes('설치 리스트') || n.includes('설치리스트')) || wb.SheetNames[0];
  const remodelSheet = wb.SheetNames.find(n => n.includes('리모델링'));
  const remodelSet = new Set();
  if (remodelSheet) {
    const rRows = sheetToRowsMap(wb.Sheets[remodelSheet]);
    for (const [rIdx, r] of rRows) {
      if (rIdx >= 6 && cleanText(r.C)) remodelSet.add(cleanText(r.C));
    }
  }

  const rows = sheetToRowsMap(wb.Sheets[sheetName]);
  const items = [];
  let excluded = 0;

  for (const [rIdx, r] of rows) {
    if (rIdx < 6) continue;
    const name = cleanText(r.C);
    if (!name) continue;
    const inside = parseIntOrNull(r.J);
    const lobby = parseIntOrNull(r.K);
    let total = parseIntOrNull(r.L);
    if (total === null && (inside !== null || lobby !== null)) {
      total = (inside || 0) + (lobby || 0);
    }
    const remU = cleanText(r.U);
    if (!total || total <= 0 || remodelSet.has(name) || (remU && remU.includes('리모델링'))) {
      excluded++;
      continue;
    }

    const sido = normalizeSido(r.E);
    const sigungu = cleanText(r.F);
    const dong = cleanText(r.G);
    const addr = sanitizeAddress(r.I);
    const coord = resolveCoord(sido, sigungu, addr, name, geocodeCache);

    const u15 = parseNumOrNull(r.O);
    const m15 = parseNumOrNull(r.P) ?? (u15 ? u15 * total : null);
    const u30 = parseNumOrNull(r.Q);
    const m30 = parseNumOrNull(r.R) ?? (u30 ? u30 * total : null);

    const remParts = [];
    if (cleanText(r.S)) remParts.push(`EV-Board: ${cleanText(r.S)}`);
    if (cleanText(r.T)) remParts.push(`M-Board: ${cleanText(r.T)}`);
    if (remU) remParts.push(remU);

    let builtYear = cleanText(r.D);
    if (builtYear === '0') builtYear = null;

    items.push({
      media_type_id: mediaTypeId,
      external_key: `mm_${rIdx}`,
      name,
      building_type: cleanText(r.B),
      region_sido: sido,
      region_sigungu: sigungu,
      region_dong: dong,
      address_road: addr,
      address_jibun: null,
      lat: coord.lat,
      lng: coord.lng,
      geocode_status: coord.status,
      built_year: builtYear,
      households: parseIntOrNull(r.N),
      population: null,
      pyeong: cleanText(r.M),
      floors: null,
      device_count: total,
      device_detail: { inside, lobby },
      unit_price_15s: u15,
      monthly_price_15s: m15,
      unit_price_30s: u30,
      monthly_price_30s: m30,
      price_unit: '월',
      price_text: null,
      is_premium: false,
      install_status: 'active',
      install_status_label: null,
      remarks: remParts.length ? remParts.join(' / ') : null,
      extra_fields: {},
    });
  }
  return { items, excluded, sheetName };
}

// 2. 포커스미디어 파서 (동네상권정보 시트만, 분홍배경 무시, SFDC ID/판매수량/비판매수량 사용자 미표기)
export function parseFocusMedia(wb, mediaTypeId, geocodeCache = new Map()) {
  const sheetName = wb.SheetNames.find(n => n.includes('동네상권정보')) || wb.SheetNames[0];
  const rows = sheetToRowsMap(wb.Sheets[sheetName]);
  const items = [];
  let excluded = 0;

  for (const [rIdx, r] of rows) {
    if (rIdx < 5) continue;
    const name = cleanText(r.A);
    if (!name) continue;
    const salesQty = parseIntOrNull(r.N);
    if (!salesQty || salesQty <= 0) { excluded++; continue; }

    const sido = normalizeSido(r.C);
    const sigungu = cleanText(r.D);
    const dong = cleanText(r.E);
    const addrJibun = sanitizeAddress(r.F);
    const addrRoad = sanitizeAddress(r.G);
    const coord = resolveCoord(sido, sigungu, addrRoad, name, geocodeCache, addrJibun);

    let pyeong = cleanText(r.K);
    if (pyeong === '0') pyeong = null;
    let pop = parseIntOrNull(r.M);
    if (pop === 0) pop = null;
    const dongList = cleanText(r.R);

    items.push({
      media_type_id: mediaTypeId,
      external_key: cleanText(r.B), // SFDC ID (내부 식별용, 사용자 UI 미노출)
      name,
      building_type: cleanText(r.H),
      region_sido: sido,
      region_sigungu: sigungu,
      region_dong: dong,
      address_road: addrRoad,
      address_jibun: addrJibun,
      lat: coord.lat,
      lng: coord.lng,
      geocode_status: coord.status,
      built_year: cleanText(r.I),
      households: parseIntOrNull(r.L),
      population: pop,
      pyeong,
      floors: cleanText(r.J),
      device_count: salesQty, // 판매수량 -> 설치대수로 표시 (SFDC ID / 비판매수량은 미표기)
      device_detail: dongList ? { dong_list: dongList } : {},
      unit_price_15s: parseNumOrNull(r.O),
      monthly_price_15s: parseNumOrNull(r.P),
      unit_price_30s: null,
      monthly_price_30s: null,
      price_unit: '월',
      price_text: null,
      is_premium: cleanText(r.Q) === 'O',
      install_status: 'active',
      install_status_label: null,
      remarks: null,
      extra_fields: {},
    });
  }
  return { items, excluded, sheetName };
}

// 3-1. 타운보드S 파서 (타운보드S 구좌현황리스트 시트만, 만첨/구좌 무시)
export function parseTownboardS(wb, mediaTypeId, geocodeCache = new Map()) {
  const sheetName = wb.SheetNames.find(n => n.includes('타운보드S') && !n.includes('신규')) || wb.SheetNames[0];
  const rows = sheetToRowsMap(wb.Sheets[sheetName]);
  const items = [];
  let excluded = 0;

  for (const [rIdx, r] of rows) {
    if (rIdx < 8) continue;
    const name = cleanText(r.D);
    if (!name) continue;
    const qty = parseIntOrNull(r.K);
    if (!qty || qty <= 0) { excluded++; continue; }

    const sido = normalizeSido(r.F);
    const sigungu = cleanText(r.G);
    const dong = cleanText(r.H);
    const addr = sanitizeAddress(r.J);
    const coord = resolveCoord(sido, sigungu, addr, name, geocodeCache);

    const u15 = parseNumOrNull(r.O);
    const m15 = parseNumOrNull(r.P) ?? (u15 ? u15 * qty : null);
    const vguide = cleanText(r.N);

    items.push({
      media_type_id: mediaTypeId,
      external_key: `tbs_${rIdx}`,
      name,
      building_type: cleanText(r.B),
      region_sido: sido,
      region_sigungu: sigungu,
      region_dong: dong,
      address_road: addr,
      address_jibun: null,
      lat: coord.lat,
      lng: coord.lng,
      geocode_status: coord.status,
      built_year: cleanText(r.E),
      households: parseIntOrNull(r.M),
      population: null,
      pyeong: cleanText(r.L),
      floors: null,
      device_count: qty,
      device_detail: vguide ? { video_guide: vguide } : {},
      unit_price_15s: u15,
      monthly_price_15s: m15,
      unit_price_30s: null,
      monthly_price_30s: null,
      price_unit: '월',
      price_text: null,
      is_premium: false,
      install_status: 'active',
      install_status_label: null,
      remarks: cleanText(r.R),
      extra_fields: {},
    });
  }
  return { items, excluded, sheetName };
}

// 3-2. 타운보드L 파서 (타운보드L리스트 시트만, 단지명 _L 포함 유지, 만첨 무시)
export function parseTownboardL(wb, mediaTypeId, geocodeCache = new Map()) {
  const sheetName = wb.SheetNames.find(n => n.includes('타운보드L')) || wb.SheetNames[0];
  const rows = sheetToRowsMap(wb.Sheets[sheetName]);
  const items = [];
  let excluded = 0;

  for (const [rIdx, r] of rows) {
    if (rIdx < 9) continue;
    const name = cleanText(r.D); // _L 포함 유지!
    if (!name) continue;
    const qty = parseIntOrNull(r.K);
    if (!qty || qty <= 0) { excluded++; continue; }

    const sido = normalizeSido(r.F);
    const sigungu = cleanText(r.G);
    const dong = cleanText(r.H);
    const addr = sanitizeAddress(r.J);
    const coord = resolveCoord(sido, sigungu, addr, name.replace(/_L$/i, ''), geocodeCache);

    const u15 = parseNumOrNull(r.O);
    const m15 = parseNumOrNull(r.P) ?? (u15 ? u15 * qty : null);
    const vguide = cleanText(r.N);

    items.push({
      media_type_id: mediaTypeId,
      external_key: `tbl_${rIdx}`,
      name,
      building_type: cleanText(r.B),
      region_sido: sido,
      region_sigungu: sigungu,
      region_dong: dong,
      address_road: addr,
      address_jibun: null,
      lat: coord.lat,
      lng: coord.lng,
      geocode_status: coord.status,
      built_year: cleanText(r.E),
      households: parseIntOrNull(r.M),
      population: null,
      pyeong: cleanText(r.L),
      floors: null,
      device_count: qty,
      device_detail: vguide ? { video_guide: vguide } : {},
      unit_price_15s: u15,
      monthly_price_15s: m15,
      unit_price_30s: null,
      monthly_price_30s: null,
      price_unit: '월',
      price_text: null,
      is_premium: false,
      install_status: 'active',
      install_status_label: null,
      remarks: cleanText(r.Q),
      extra_fields: {},
    });
  }
  return { items, excluded, sheetName };
}

// 4. 현대HT 전자게시판 파서 (HT_로컬파트너사 시트만, 숨김시트/J열 완전 제외, 설치예정 표기, 지역접두사 삭제)
export function parseHyundaiHT(wb, mediaTypeId, geocodeCache = new Map()) {
  const sheetName = wb.SheetNames.find(n => n.includes('HT_로컬파트너사')) || wb.SheetNames[0];
  const rows = sheetToRowsMap(wb.Sheets[sheetName]);
  const items = [];
  let excluded = 0;

  for (const [rIdx, r] of rows) {
    if (rIdx < 5) continue;
    const rawName = cleanText(r.D);
    if (!rawName) continue;

    // 지역 접두사 삭제 (서울_, 경기_, 인천_ 등)
    const name = rawName.replace(/^(서울|경기|인천|부산|대구|대전|광주|울산|세종|강원|충북|충남|전북|전남|경북|경남|제주)_/, '').trim();
    const addr = sanitizeAddress(r.E);

    let sido = null;
    let sigungu = null;
    const m = addr ? addr.match(/^(서울\S*|경기\S*|인천\S*|부산\S*|대구\S*|대전\S*|광주\S*|울산\S*|세종\S*|강원\S*|충\S*|전\S*|경\S*|제주\S*)\s+([가-힣]+[시군구])/) : null;
    if (m) {
      sido = normalizeSido(m[1]);
      sigungu = m[2];
    } else {
      const cReg = cleanText(r.C) || '';
      if (/인천|안천|송도/.test(cReg)) sido = '인천광역시';
      else if (/서울/.test(cReg)) sido = '서울특별시';
      else if (/경기|용인|수원|성남|고양|화성|파주|김포|남양주|하남|시흥|부천|안양|안산|평택|광명|과천|구리|의정부/.test(cReg)) sido = '경기도';
      else sido = normalizeSido(cReg);
      const gm = addr ? addr.match(/([가-힣]+[시군구])/) : null;
      if (gm) sigungu = gm[1];
    }

    const coord = resolveCoord(sido, sigungu, addr, name, geocodeCache);

    let bType = '아파트';
    if (name.includes('오피스텔')) bType = '오피스텔';
    else if (name.includes('지식산업')) bType = '지식산업센터';
    else if (name.includes('주상복합')) bType = '주상복합';

    const qty = parseIntOrNull(r.G);
    const rawPrice = cleanText(r.H);
    let m15 = parseNumOrNull(rawPrice);
    let priceText = null;
    if (m15 === null && rawPrice) {
      priceText = rawPrice;
      const matches = rawPrice.match(/[\d,]{5,}/g);
      if (matches) {
        const nums = matches.map(parseNumOrNull).filter(Boolean);
        if (nums.length) m15 = Math.min(...nums);
      }
    }

    const remI = cleanText(r.I);
    let installStatus = 'active';
    let installLabel = null;
    if (remI) {
      if (remI.includes('설치계약예정')) { installStatus = 'contract_scheduled'; installLabel = '설치계약예정'; }
      else if (remI.includes('설치예정')) { installStatus = 'scheduled'; installLabel = '설치예정'; }
    }

    // J열(정책)은 보안상 완전히 무시!
    items.push({
      media_type_id: mediaTypeId,
      external_key: `ht_${rIdx}`,
      name,
      building_type: bType,
      region_sido: sido,
      region_sigungu: sigungu,
      region_dong: null,
      address_road: addr,
      address_jibun: null,
      lat: coord.lat,
      lng: coord.lng,
      geocode_status: coord.status,
      built_year: null,
      households: parseIntOrNull(r.F),
      population: null,
      pyeong: null,
      floors: null,
      device_count: qty,
      device_detail: {},
      unit_price_15s: (m15 && qty && qty > 0 && !priceText) ? Math.round(m15 / qty) : null,
      monthly_price_15s: m15,
      unit_price_30s: null,
      monthly_price_30s: null,
      price_unit: '월',
      price_text: priceText,
      is_premium: false,
      install_status: installStatus,
      install_status_label: installLabel,
      remarks: remI,
      extra_fields: {},
    });
  }
  return { items, excluded, sheetName };
}

// 5. 추후 등록되는 5번/6번+ 신규 매체용 동적 커스텀 엑셀 파서!
export function parseCustomExcel(wb, mediaType, geocodeCache = new Map()) {
  const cfg = mediaType.parser_config || {};
  const sheetName = (cfg.sheetName && wb.SheetNames.includes(cfg.sheetName)) ? cfg.sheetName : wb.SheetNames[0];
  const startRow = Number(cfg.dataStartRow) || 2;
  const cols = cfg.columns || {};
  const rows = sheetToRowsMap(wb.Sheets[sheetName]);
  const items = [];
  let excluded = 0;

  const excludeKeywords = (cfg.excludeKeywords || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  for (const [rIdx, r] of rows) {
    if (rIdx < startRow) continue;
    let name = cols.name ? cleanText(r[cols.name]) : null;
    if (!name) continue;

    if (cfg.stripRegionPrefix) {
      name = name.replace(/^(서울|경기|인천|부산|대구|대전|광주|울산|세종|강원|충북|충남|전북|전남|경북|경남|제주)_/, '').trim();
    }

    const qty = cols.device_count ? parseIntOrNull(r[cols.device_count]) : null;
    if (cfg.excludeZeroQty && cols.device_count && (!qty || qty <= 0)) {
      excluded++;
      continue;
    }

    const remarks = cols.remarks ? cleanText(r[cols.remarks]) : null;
    if (excludeKeywords.length && remarks && excludeKeywords.some(kw => remarks.includes(kw))) {
      excluded++;
      continue;
    }

    const sido = normalizeSido(cols.region_sido ? r[cols.region_sido] : null);
    const sigungu = cols.region_sigungu ? cleanText(r[cols.region_sigungu]) : null;
    const dong = cols.region_dong ? cleanText(r[cols.region_dong]) : null;
    const addrRoad = cols.address_road ? sanitizeAddress(r[cols.address_road]) : null;
    const addrJibun = cols.address_jibun ? sanitizeAddress(r[cols.address_jibun]) : null;

    // 위도/경도 컬럼이 엑셀에 직접 있는 경우도 지원!
    let lat = cols.lat ? Number(r[cols.lat]) : NaN;
    let lng = cols.lng ? Number(r[cols.lng]) : NaN;
    let geocodeStatus = 'exact';
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) {
      const coord = resolveCoord(sido, sigungu, addrRoad, name, geocodeCache, addrJibun);
      lat = coord.lat;
      lng = coord.lng;
      geocodeStatus = coord.status;
    }

    const rawPrice = cols.monthly_price_15s ? cleanText(r[cols.monthly_price_15s]) : null;
    const m15 = parseNumOrNull(rawPrice);
    const priceText = (m15 === null && rawPrice) ? rawPrice : null;

    const extraFields = {};
    if (Array.isArray(cfg.extraColumns)) {
      for (const ec of cfg.extraColumns) {
        if (ec.col && ec.label && r[ec.col] !== undefined) {
          const val = cleanText(r[ec.col]);
          if (val !== null) extraFields[ec.label] = val;
        }
      }
    }

    let installStatus = 'active';
    let installLabel = null;
    if (remarks) {
      if (remarks.includes('설치계약예정')) { installStatus = 'contract_scheduled'; installLabel = '설치계약예정'; }
      else if (remarks.includes('설치예정')) { installStatus = 'scheduled'; installLabel = '설치예정'; }
    }

    items.push({
      media_type_id: mediaType.id,
      external_key: `custom_${mediaType.code}_${rIdx}`,
      name,
      building_type: cols.building_type ? cleanText(r[cols.building_type]) : '기타',
      region_sido: sido,
      region_sigungu: sigungu,
      region_dong: dong,
      address_road: addrRoad,
      address_jibun: addrJibun,
      lat,
      lng,
      geocode_status: geocodeStatus,
      built_year: cols.built_year ? cleanText(r[cols.built_year]) : null,
      households: cols.households ? parseIntOrNull(r[cols.households]) : null,
      population: cols.population ? parseIntOrNull(r[cols.population]) : null,
      pyeong: cols.pyeong ? cleanText(r[cols.pyeong]) : null,
      floors: cols.floors ? cleanText(r[cols.floors]) : null,
      device_count: cfg.hideDeviceCount ? null : qty,
      device_detail: {},
      unit_price_15s: cols.unit_price_15s ? parseNumOrNull(r[cols.unit_price_15s]) : null,
      monthly_price_15s: m15,
      unit_price_30s: cols.unit_price_30s ? parseNumOrNull(r[cols.unit_price_30s]) : null,
      monthly_price_30s: cols.monthly_price_30s ? parseNumOrNull(r[cols.monthly_price_30s]) : null,
      price_unit: mediaType.price_unit || '월',
      price_text: priceText,
      is_premium: false,
      install_status: installStatus,
      install_status_label: installLabel,
      remarks,
      extra_fields: extraFields,
    });
  }
  return { items, excluded, sheetName };
}

function lookupCacheKey(geocodeCache, rawAddr) {
  if (!rawAddr || !geocodeCache || !geocodeCache.size) return null;
  const norm = String(rawAddr).replace(/\s+/g, ' ').trim();
  if (geocodeCache.has(norm)) return geocodeCache.get(norm);
  const noParen = norm.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (noParen && geocodeCache.has(noParen)) return geocodeCache.get(noParen);
  const noComma = noParen.split(',')[0].replace(/\s+/g, ' ').trim();
  if (noComma && geocodeCache.has(noComma)) return geocodeCache.get(noComma);
  const beforeParen = norm.split('(')[0].split(',')[0].replace(/\s+/g, ' ').trim();
  if (beforeParen && geocodeCache.has(beforeParen)) return geocodeCache.get(beforeParen);
  return null;
}

function resolveCoord(sido, sigungu, addr, name, geocodeCache, addrAlt = null) {
  const hit = lookupCacheKey(geocodeCache, addr) || lookupCacheKey(geocodeCache, addrAlt);
  if (hit) {
    return { lat: hit.lat, lng: hit.lng, status: 'exact' };
  }
  const [lat, lng] = inferApproxCoord(sido, sigungu, addr || addrAlt, name);
  return { lat, lng, status: 'approx' };
}

// 시트 미리보기 (신규 엑셀 컬럼 매핑 UI용: 상위 12행 + 열 문자 A..Z)
export function previewWorkbookSheet(wb, sheetName, maxRows = 12) {
  const ws = wb.Sheets[sheetName];
  if (!ws || !ws['!ref']) return { columns: [], rows: [] };
  const range = window.XLSX.utils.decode_range(ws['!ref']);
  const maxC = Math.min(range.e.c, 25);
  const maxR = Math.min(range.e.r, maxRows - 1);
  const columns = [];
  for (let c = range.s.c; c <= maxC; c++) columns.push(window.XLSX.utils.encode_col(c));
  const rows = [];
  for (let r = range.s.r; r <= maxR; r++) {
    const row = { _rowNum: r + 1 };
    for (let c = range.s.c; c <= maxC; c++) {
      const col = window.XLSX.utils.encode_col(c);
      const cell = ws[window.XLSX.utils.encode_cell({ r, c })];
      row[col] = cell && cell.t !== 'e' ? String(cell.v ?? '') : '';
    }
    rows.push(row);
  }
  return { columns, rows };
}
