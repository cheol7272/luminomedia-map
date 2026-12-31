import { sb } from './supabase-client.js?v=20261231a';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

/**
 * 단지명 정규화 키 (엑셀 재업로드·매체별 표기 차이와 무관하게 사진을 영구 유지/매칭)
 * 예: "서울_래미안 원베일리", "래미안원베일리_L" -> "래미안원베일리"
 */
export function normalizeComplexKey(name) {
  if (!name) return '';
  return String(name)
    .trim()
    .replace(/^(서울|경기|인천|부산|대구|대전|광주|울산|세종|강원|충북|충남|전북|전남|경북|경남|제주)_/, '')
    .replace(/_L$/i, '')
    .replace(/\s+/g, '')
    .replace(/[()\[\]·\-_,./]/g, '')
    .toLowerCase();
}

/**
 * 구글 드라이브 공유 링크 / URL / 파일 ID에서 File ID 추출
 */
export function extractDriveFileId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (!s) return null;

  // 1. /file/d/<ID>/ 또는 /d/<ID>
  let m = s.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]{15,60})/);
  if (m) return m[1];

  // 2. ?id=<ID> 또는 &id=<ID>
  m = s.match(/[?&]id=([a-zA-Z0-9_-]{15,60})/);
  if (m) return m[1];

  // 3. 순수 파일 ID만 붙여넣은 경우
  if (/^[a-zA-Z0-9_-]{20,60}$/.test(s)) return s;

  return null;
}

/**
 * 구글 드라이브 File ID → 브라우저 안정적 이미지 URL 생성
 */
export function getDriveImageUrls(fileId) {
  const id = encodeURIComponent(fileId);
  return {
    thumb: `https://drive.google.com/thumbnail?id=${id}&sz=w400`,
    full: `https://drive.google.com/thumbnail?id=${id}&sz=w1400`,
    fallback: `https://lh3.googleusercontent.com/d/${id}=w1400`,
    viewUrl: `https://drive.google.com/file/d/${id}/view`,
  };
}

/**
 * Supabase map_complex_photos 전체 조회 및 complex_key 인덱스 구축
 */
export async function fetchPhotoIndex() {
  const index = new Map();
  const list = [];
  const { data, error } = await sb
    .from('map_complex_photos')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })
    .limit(10000);

  if (error || !data) return { index, list };

  for (const row of data) {
    list.push(row);
    if (!index.has(row.complex_key)) index.set(row.complex_key, []);
    index.get(row.complex_key).push(row);
  }
  return { index, list };
}

/**
 * 특정 매체 아이템에 매칭되는 설치 사진 목록 반환
 * 우선순위: 1) 해당 매체 전용 사진 (media_code 일치) → 2) 단지 공통 사진 (media_code === null)
 */
export function getPhotosForItem(photoIndex, item) {
  if (!photoIndex || !item) return [];
  const key = normalizeComplexKey(item.name);
  if (!key) return [];
  const candidates = photoIndex.get(key) || [];
  if (!candidates.length) return [];

  const specific = [];
  const common = [];
  const seen = new Set();

  for (const p of candidates) {
    if (seen.has(p.drive_file_id)) continue;
    if (p.media_code && p.media_code === item.media_code) {
      specific.push(p);
      seen.add(p.drive_file_id);
    } else if (!p.media_code) {
      common.push(p);
      seen.add(p.drive_file_id);
    }
  }
  return [...specific, ...common];
}

/**
 * Supabase map_complex_notes 전체 조회 (현대HT 설치위치 등 엑셀 업데이트 시 영구 유지)
 */
export async function fetchComplexNotesIndex() {
  const index = new Map();
  const { data, error } = await sb
    .from('map_complex_notes')
    .select('*')
    .limit(10000);
  if (error || !data) return index;

  for (const row of data) {
    index.set(`${row.media_code}::${row.complex_key}`, row);
  }
  return index;
}

export function getInstallLocationForItem(notesIndex, item) {
  if (!notesIndex || !item) return '';
  const key = normalizeComplexKey(item.name);
  if (!key) return '';
  const rec = notesIndex.get(`${item.media_code}::${key}`);
  return rec?.install_location || '';
}

export async function saveComplexInstallLocation({ mediaCode, complexName, installLocation, user }) {
  const complexKey = normalizeComplexKey(complexName);
  if (!complexKey) throw new Error('단지명이 올바르지 않습니다.');
  const trimmed = (installLocation || '').trim();

  const { data, error } = await sb
    .from('map_complex_notes')
    .upsert({
      media_code: mediaCode,
      complex_key: complexKey,
      complex_name: complexName,
      install_location: trimmed || null,
      updated_by: user?.id || null,
      updated_by_email: user?.email || null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'media_code,complex_key' })
    .select()
    .single();

  if (error) throw error;
  return data;
}

/**
 * 관리자 구글 드라이브 중앙 업로드 가능 여부 확인 (토큰 노출 없음 · 전 계정 공통 호출)
 */
export async function checkAdminDriveUploadStatus() {
  try {
    const { data, error } = await sb.functions.invoke('upload-complex-photo', {
      body: { action: 'status' },
    });
    if (!error && data && data.ok) {
      return {
        ok: true,
        configured: Boolean(data.configured),
        adminConnected: Boolean(data.adminConnected),
        adminDriveReady: Boolean(data.adminDriveReady),
      };
    }
  } catch (err) {
    console.warn('관리자 드라이브 상태 확인 오류:', err);
  }
  return { ok: false, configured: false, adminConnected: false, adminDriveReady: false };
}

/**
 * 이미지 파일 클라이언트 최적화 (가로 최대 1920px 비율 유지 리사이즈 + 자동 밝기/대비 + JPEG 품질 최적화)
 * - EXIF 회전 정보 보존 (스마트폰 촬영 사진 회전 방지)
 * - 어두운 엘리베이터/로비 사진은 부드럽게 밝기 보정, 과노출은 하이라이트 억제 (256-LUT 고속 처리)
 * - 사파리/안드로이드 WebView 등 모든 브라우저 호환 (ctx.filter 미사용)
 */
export async function optimizeImageFileForUpload(file, options = {}) {
  const maxWidth = Number(options.maxWidth || 1920);
  const autoEnhance = options.autoEnhance !== false;
  const maxBytes = Number(options.maxBytes || (2.5 * 1024 * 1024));
  const origBytes = Number(file?.size || 0);

  // GIF(움짤)나 비이미지 파일은 원본 유지
  if (!file || !file.type || !file.type.startsWith('image/') || file.type === 'image/gif') {
    return {
      file,
      origWidth: 0,
      origHeight: 0,
      width: 0,
      height: 0,
      origBytes,
      outBytes: origBytes,
      enhanced: false,
      brightnessAdjusted: 0,
      skipped: true,
    };
  }

  // 1. 이미지 디코딩 (EXIF 방향 자동 보정)
  let source = null;
  let origWidth = 0;
  let origHeight = 0;
  let closeSource = () => {};
  try {
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        source = bmp;
        origWidth = bmp.width;
        origHeight = bmp.height;
        closeSource = () => { try { bmp.close(); } catch { /* ignore */ } };
      } catch {
        const bmp = await createImageBitmap(file);
        source = bmp;
        origWidth = bmp.width;
        origHeight = bmp.height;
        closeSource = () => { try { bmp.close(); } catch { /* ignore */ } };
      }
    }
    if (!source) {
      const objUrl = URL.createObjectURL(file);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('이미지 디코딩 실패'));
        el.src = objUrl;
      });
      source = img;
      origWidth = img.naturalWidth || img.width;
      origHeight = img.naturalHeight || img.height;
      closeSource = () => URL.revokeObjectURL(objUrl);
    }

    if (!origWidth || !origHeight) {
      throw new Error('이미지 크기를 읽을 수 없습니다.');
    }

    // 2. 가로 최대 1920px 비율 유지 리사이즈 (작은 사진은 확대하지 않음)
    const resized = origWidth > maxWidth;
    const targetW = resized ? maxWidth : origWidth;
    const targetH = resized ? Math.max(1, Math.round(origHeight * (maxWidth / origWidth))) : origHeight;

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { willReadFrequently: autoEnhance });
    // 투명 PNG 등을 JPEG 변환 시 검은 배경이 되지 않도록 흰색 바닥 채우기
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, targetW, targetH);

    // 3. 자동 밝기/대비 최적화 (Luminance Histogram 기반 256-entry LUT)
    let brightnessAdjusted = 0; // % 변화 추정치 (음수=어둡게, 양수=밝게)
    let didEnhance = false;
    if (autoEnhance) {
      const sampleW = Math.min(240, targetW);
      const sampleH = Math.max(1, Math.round(targetH * (sampleW / targetW)));
      const sCanvas = document.createElement('canvas');
      sCanvas.width = sampleW;
      sCanvas.height = sampleH;
      const sCtx = sCanvas.getContext('2d', { willReadFrequently: true });
      sCtx.drawImage(canvas, 0, 0, sampleW, sampleH);
      const sData = sCtx.getImageData(0, 0, sampleW, sampleH).data;

      const hist = new Uint32Array(256);
      const totalPx = sampleW * sampleH;
      let lumSum = 0;
      for (let i = 0; i < sData.length; i += 4) {
        const y = Math.min(255, Math.max(0, Math.round(0.2126 * sData[i] + 0.7152 * sData[i + 1] + 0.0722 * sData[i + 2])));
        hist[y] += 1;
        lumSum += y;
      }
      const meanLum = lumSum / Math.max(1, totalPx);

      const findPercentile = (pct) => {
        const target = totalPx * pct;
        let acc = 0;
        for (let v = 0; v < 256; v++) {
          acc += hist[v];
          if (acc >= target) return v;
        }
        return 255;
      };
      const p02 = findPercentile(0.02);
      const p98 = findPercentile(0.98);

      // 부드러운 자동 레벨 범위 계산 (과보정 방지 클램핑)
      const lo = Math.min(48, Math.max(0, p02));
      const hi = Math.max(208, Math.min(255, p98));
      const hasRangeStretch = (lo > 8 || hi < 245) && (hi - lo > 90);

      // 평균 밝기 기준 부드러운 감마 보정 (실내/엘리베이터 어두운 사진 보정에 최적화)
      let gamma = 1.0;
      if (meanLum < 118) {
        // 어두운 사진: 최대 gamma 0.72 까지 자연스럽게 밝기 상승
        gamma = Math.max(0.72, Math.min(0.98, Math.log(0.51) / Math.log(Math.max(0.18, meanLum / 255))));
        brightnessAdjusted = Math.round((1 / gamma - 1) * 100);
      } else if (meanLum > 192) {
        // 과노출 사진: 부드럽게 하이라이트 억제
        gamma = Math.min(1.22, Math.max(1.03, Math.log(0.60) / Math.log(Math.min(0.94, meanLum / 255))));
        brightnessAdjusted = -Math.round((gamma - 1) * 100);
      }

      if (hasRangeStretch || Math.abs(gamma - 1.0) >= 0.03) {
        const lut = new Uint8Array(256);
        const span = Math.max(1, hi - lo);
        const stretchMix = 0.55; // 원본 톤을 해치지 않도록 55%만 소프트 블렌딩
        for (let v = 0; v < 256; v++) {
          const stretched = Math.min(255, Math.max(0, ((v - lo) / span) * 255));
          const blended = hasRangeStretch ? (v * (1 - stretchMix) + stretched * stretchMix) : v;
          const norm = Math.min(1, Math.max(0, blended / 255));
          lut[v] = Math.min(255, Math.max(0, Math.round(Math.pow(norm, gamma) * 255)));
        }

        const imgData = ctx.getImageData(0, 0, targetW, targetH);
        const d = imgData.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = lut[d[i]];
          d[i + 1] = lut[d[i + 1]];
          d[i + 2] = lut[d[i + 2]];
        }
        ctx.putImageData(imgData, 0, 0);
        didEnhance = true;
      }
    }

    // 4. JPEG 품질 최적화 (선명도 유지 Q=0.86 시작, 2.5MB 초과 시 자동 하향)
    const canvasToBlob = (q) => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', q));
    let outBlob = await canvasToBlob(0.86);
    if (outBlob && outBlob.size > maxBytes) {
      for (const q of [0.80, 0.74, 0.68]) {
        const nextBlob = await canvasToBlob(q);
        if (nextBlob) outBlob = nextBlob;
        if (outBlob && outBlob.size <= maxBytes) break;
      }
    }

    if (!outBlob) {
      throw new Error('이미지 압축 변환에 실패했습니다.');
    }

    // 리사이즈/밝기보정이 전혀 없었고 원본이 더 작다면 원본 유지
    if (!resized && !didEnhance && origBytes > 0 && outBlob.size >= origBytes) {
      return {
        file,
        origWidth,
        origHeight,
        width: targetW,
        height: targetH,
        origBytes,
        outBytes: origBytes,
        enhanced: false,
        brightnessAdjusted: 0,
        skipped: false,
      };
    }

    const baseName = String(file.name || 'photo').replace(/\.[^.]+$/, '');
    const outFile = new File([outBlob], `${baseName}.jpg`, {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });

    return {
      file: outFile,
      origWidth,
      origHeight,
      width: targetW,
      height: targetH,
      origBytes,
      outBytes: outFile.size,
      enhanced: didEnhance,
      brightnessAdjusted,
      skipped: false,
    };
  } finally {
    closeSource();
  }
}

/**
 * 웹에서 선택한 이미지 파일을 관리자(Admin) 구글 드라이브에만 중앙 저장하고
 * 공개 뷰어 권한 부여 후 map_complex_photos에 메타데이터 저장 → 로그인한 모든 계정에 즉시 공유!
 * (개인 계정에서 업로드해도 관리자 구글 드라이브로 자동 저장되며, Supabase Storage 미사용)
 */
export async function uploadComplexPhotoFiles({
  files,
  complexName,
  mediaCode = null,
  externalKey = null,
  caption = null,
  user = null,
  isAdmin = false,
  optimize = true,
  maxWidth = 1920,
  autoEnhance = true,
  onProgress = null,
}) {
  const fileList = Array.from(files || []).filter(f => f && f.type && f.type.startsWith('image/'));
  if (!fileList.length) throw new Error('업로드할 이미지 파일(JPG/PNG/WEBP 등)을 선택해 주세요.');

  const MAX_RAW_BYTES = 30 * 1024 * 1024;
  for (const f of fileList) {
    if (f.size > MAX_RAW_BYTES) {
      throw new Error(`파일 "${f.name}"이 30MB를 초과합니다. 더 작은 사진으로 선택해 주세요.`);
    }
  }

  const complexKey = normalizeComplexKey(complexName);
  if (!complexKey) throw new Error('단지명을 먼저 입력해 주세요.');

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) throw new Error('로그인이 필요합니다.');

  // 업로드 전 모든 이미지 최적화 (가로 1920px 비율 리사이즈 + 밝기/품질 자동 최적화)
  const prepared = [];
  let totalOrigBytes = 0;
  let totalOutBytes = 0;
  let enhancedCount = 0;
  for (let i = 0; i < fileList.length; i++) {
    const raw = fileList[i];
    totalOrigBytes += raw.size || 0;
    if (optimize) {
      if (onProgress) onProgress(i, fileList.length, `${raw.name} (1920px · 밝기/품질 최적화 중...)`);
      const opt = await optimizeImageFileForUpload(raw, { maxWidth, autoEnhance });
      totalOutBytes += opt.outBytes || opt.file.size || 0;
      if (opt.enhanced) enhancedCount += 1;
      prepared.push(opt.file);
    } else {
      if (raw.size > 15 * 1024 * 1024) {
        throw new Error(`파일 "${raw.name}"이 15MB를 초과합니다. 최적화 옵션을 켜고 올려주세요.`);
      }
      totalOutBytes += raw.size || 0;
      prepared.push(raw);
    }
  }

  const inserted = [];
  let nonPublicCount = 0;
  const stats = {
    totalOrigBytes,
    totalOutBytes,
    enhancedCount,
    optimized: Boolean(optimize),
    maxWidth,
  };

  // 1순위: 서버 Edge Function (upload-complex-photo) → 무조건 관리자 구글 드라이브로 저장
  const status = await checkAdminDriveUploadStatus();
  if (status.adminDriveReady) {
    for (let i = 0; i < prepared.length; i++) {
      const file = prepared[i];
      if (onProgress) onProgress(i, prepared.length, file.name);

      const fd = new FormData();
      fd.append('file', file, file.name);
      fd.append('complexName', complexName);
      if (mediaCode) fd.append('mediaCode', mediaCode);
      if (externalKey) fd.append('externalKey', externalKey);
      if (caption) fd.append('caption', caption);
      fd.append('sortOrder', String(i));

      const res = await fetch(`${SUPABASE_URL}/functions/v1/upload-complex-photo`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          apikey: SUPABASE_KEY,
        },
        body: fd,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        if (json.error === 'ADMIN_DRIVE_NOT_CONNECTED') {
          throw new Error('ADMIN_DRIVE_NOT_CONNECTED');
        }
        throw new Error(json.message || json.error || `업로드 실패 (${res.status})`);
      }
      if (!json.isPublic) nonPublicCount += 1;
      if (json.photo) inserted.push(json.photo);
    }
    if (onProgress) onProgress(prepared.length, prepared.length, '완료');
    return { inserted, nonPublicCount, target: 'admin_gdrive', stats };
  }

  // 2순위: 관리자 계정이 직접 브라우저에 Google Drive 토큰을 연결해 둔 경우에만 직접 업로드 허용
  // (개인 일반 계정은 절대 본인 드라이브가 아닌 관리자 드라이브로만 저장되도록 차단!)
  if (isAdmin && window.LuminosGDrive) {
    const tok = await window.LuminosGDrive.ensureToken(sb);
    if (tok) {
      for (let i = 0; i < prepared.length; i++) {
        const file = prepared[i];
        if (onProgress) onProgress(i, prepared.length, file.name);

        const extMatch = String(file.name || '').match(/\.([a-zA-Z0-9]{2,5})$/);
        const ext = extMatch ? extMatch[1].toLowerCase() : (file.type === 'image/png' ? 'png' : 'jpg');
        const safePrefix = complexKey.slice(0, 24) || 'complex';
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
        const uploadName = `${safePrefix}_${mediaCode || 'common'}_${stamp}_${i + 1}.${ext}`;

        const uploaded = await window.LuminosGDrive.uploadBlob(file, uploadName, 'AdMap_ComplexPhotos', {
          token: tok,
          makePublic: true,
        });
        if (!uploaded.isPublic) nonPublicCount += 1;

        const { data, error } = await sb.from('map_complex_photos').insert({
          complex_key: complexKey,
          complex_name: complexName,
          media_code: mediaCode || null,
          external_key: externalKey || null,
          drive_file_id: uploaded.fileId,
          drive_url: uploaded.url,
          caption: caption || null,
          sort_order: i,
          uploaded_by: user?.id || null,
          uploaded_by_email: user?.email || null,
        }).select().single();
        if (error) throw error;
        inserted.push(data);
      }
      if (onProgress) onProgress(prepared.length, prepared.length, '완료');
      return { inserted, nonPublicCount, target: 'admin_gdrive', stats };
    }
  }

  throw new Error('ADMIN_DRIVE_NOT_CONNECTED');
}
