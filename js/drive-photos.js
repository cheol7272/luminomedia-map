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
  onProgress = null,
}) {
  const fileList = Array.from(files || []).filter(f => f && f.type && f.type.startsWith('image/'));
  if (!fileList.length) throw new Error('업로드할 이미지 파일(JPG/PNG/WEBP 등)을 선택해 주세요.');

  const MAX_BYTES = 15 * 1024 * 1024;
  for (const f of fileList) {
    if (f.size > MAX_BYTES) {
      throw new Error(`파일 "${f.name}"이 15MB를 초과합니다. 더 작은 사진으로 선택해 주세요.`);
    }
  }

  const complexKey = normalizeComplexKey(complexName);
  if (!complexKey) throw new Error('단지명을 먼저 입력해 주세요.');

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) throw new Error('로그인이 필요합니다.');

  const inserted = [];
  let nonPublicCount = 0;

  // 1순위: 서버 Edge Function (upload-complex-photo) → 무조건 관리자 구글 드라이브로 저장
  const status = await checkAdminDriveUploadStatus();
  if (status.adminDriveReady) {
    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      if (onProgress) onProgress(i, fileList.length, file.name);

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
    if (onProgress) onProgress(fileList.length, fileList.length, '완료');
    return { inserted, nonPublicCount, target: 'admin_gdrive' };
  }

  // 2순위: 관리자 계정이 직접 브라우저에 Google Drive 토큰을 연결해 둔 경우에만 직접 업로드 허용
  // (개인 일반 계정은 절대 본인 드라이브가 아닌 관리자 드라이브로만 저장되도록 차단!)
  if (isAdmin && window.LuminosGDrive) {
    const tok = await window.LuminosGDrive.ensureToken(sb);
    if (tok) {
      for (let i = 0; i < fileList.length; i++) {
        const file = fileList[i];
        if (onProgress) onProgress(i, fileList.length, file.name);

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
      if (onProgress) onProgress(fileList.length, fileList.length, '완료');
      return { inserted, nonPublicCount, target: 'admin_gdrive' };
    }
  }

  throw new Error('ADMIN_DRIVE_NOT_CONNECTED');
}
