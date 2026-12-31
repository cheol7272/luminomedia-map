/* 루미노미디어 Google Drive Media Storage (Direct REST API)
 * - Reuses the same Google OAuth Client ID as gcal.js (luminos_gcal_client_id)
 * - Uploads contract images & ad videos/posters directly to Google Drive ONLY
 * - Web/Supabase stores ONLY lightweight text metadata + Drive webViewLink
 */
(function (global) {
  'use strict';

  const BACKUP_FOLDER_ID = '1psXVJMUNzMWhmICIT6fmT_SX9SVN58Z5';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const TOKEN_KEY = 'luminos_gdrive_token';
  const EXPIRY_KEY = 'luminos_gdrive_token_exp';
  const CLIENT_ID_KEY = 'luminos_gcal_client_id';
  const SUBFOLDER_CACHE_KEY = 'luminos_gdrive_subfolders';

  function getToken() {
    // Prefer dedicated Drive token, or shared token from gcal if present
    const tok = localStorage.getItem(TOKEN_KEY) || '';
    const exp = Number(localStorage.getItem(EXPIRY_KEY) || 0);
    if (tok && Date.now() < exp - 30000) return tok;
    const gcalTok = localStorage.getItem('luminos_gcal_token') || '';
    const gcalExp = Number(localStorage.getItem('luminos_gcal_token_exp') || 0);
    if (gcalTok && Date.now() < gcalExp - 30000 && localStorage.getItem('luminos_gcal_has_drive') === '1') {
      return gcalTok;
    }
    return '';
  }

  async function ensureToken(sb) {
    const existing = getToken();
    if (existing) return existing;
    if (!sb || !sb.functions || !sb.functions.invoke) return '';
    try {
      const { data, error } = await sb.functions.invoke('google-oauth', { body: { action: 'refresh' } });
      if (!error && data && data.ok && data.access_token) {
        const scopes = String(data.scope || '');
        if (!scopes || scopes.includes('drive')) {
          setToken(data.access_token, data.expires_in || 3500);
          localStorage.setItem('luminos_gcal_token', data.access_token);
          localStorage.setItem('luminos_gcal_token_exp', String(Date.now() + (Number(data.expires_in || 3500) * 1000)));
          localStorage.setItem('luminos_gcal_has_drive', '1');
          return data.access_token;
        }
      }
    } catch (err) {
      console.warn('Google Drive 토큰 자동 갱신 실패:', err);
    }
    return '';
  }

  async function setPublicReadPermission(fileId, tok) {
    try {
      const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ role: 'reader', type: 'anyone' })
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  function setToken(accessToken, expiresInSec) {
    if (!accessToken) {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(EXPIRY_KEY);
      return;
    }
    localStorage.setItem(TOKEN_KEY, accessToken);
    localStorage.setItem(EXPIRY_KEY, String(Date.now() + (Number(expiresInSec || 3500) * 1000)));
  }

  function getClientId() {
    return (localStorage.getItem(CLIENT_ID_KEY) || '').trim();
  }

  function isConnected() {
    return Boolean(getToken());
  }

  async function ensureSubfolder(name, parentId = BACKUP_FOLDER_ID) {
    const tok = getToken();
    if (!tok) throw new Error('GDRIVE_NOT_CONNECTED');
    let cache = {};
    try { cache = JSON.parse(localStorage.getItem(SUBFOLDER_CACHE_KEY) || '{}'); } catch { cache = {}; }
    const cacheKey = `${parentId}:${name}`;
    if (cache[cacheKey]) return cache[cacheKey];

    // Check if subfolder already exists
    const q = encodeURIComponent(`name = '${name.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
      headers: { Authorization: `Bearer ${tok}` }
    });
    if (searchRes.ok) {
      const sd = await searchRes.json();
      if (sd.files && sd.files.length > 0) {
        cache[cacheKey] = sd.files[0].id;
        localStorage.setItem(SUBFOLDER_CACHE_KEY, JSON.stringify(cache));
        return sd.files[0].id;
      }
    }

    // Create subfolder under AdFlow_Backups (fallback to Drive root if parent inaccessible with drive.file)
    let createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId]
      })
    });
    if (!createRes.ok) {
      // Fallback: create under root if user created app folder with drive.file scope
      createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: `LuminoMedia_${name}`,
          mimeType: 'application/vnd.google-apps.folder'
        })
      });
    }
    if (!createRes.ok) {
      const err = await createRes.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Drive 폴더 생성 오류 (${createRes.status})`);
    }
    const created = await createRes.json();
    cache[cacheKey] = created.id;
    localStorage.setItem(SUBFOLDER_CACHE_KEY, JSON.stringify(cache));
    return created.id;
  }

  async function uploadBlob(blob, filename, subfolder = 'AdMedia', opts = {}) {
    const tok = opts.token || getToken();
    if (!tok) throw new Error('GDRIVE_NOT_CONNECTED');

    const folderId = await ensureSubfolder(subfolder);
    const meta = {
      name: filename || `media_${Date.now()}`,
      parents: [folderId]
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
    form.append('file', blob, meta.name);

    const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}` },
      body: form
    });
    if (res.status === 401 || res.status === 403) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || 'Google Drive 권한을 확인한 뒤 다시 연결해 주세요.');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Google Drive 업로드 실패 (${res.status})`);
    }
    const data = await res.json();
    let isPublic = false;
    if (opts.makePublic !== false && data.id) {
      isPublic = await setPublicReadPermission(data.id, tok);
    }
    return {
      ok: true,
      fileId: data.id,
      name: data.name || filename,
      mimeType: data.mimeType || blob.type || '',
      size: Number(data.size || blob.size || 0),
      url: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view`,
      storage: 'gdrive',
      isPublic
    };
  }

  async function uploadDataUrl(dataUrl, filename, subfolder = 'Contracts') {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return uploadBlob(blob, filename, subfolder);
  }

  async function downloadFileBlob(fileId) {
    const tok = getToken();
    if (!tok) throw new Error('GDRIVE_NOT_CONNECTED');
    if (!fileId) throw new Error('파일 ID가 없습니다.');
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${tok}` }
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Google Drive 파일 다운로드 실패 (${res.status})`);
    }
    return res.blob();
  }

  global.LuminosGDrive = {
    DRIVE_SCOPE,
    BACKUP_FOLDER_ID,
    isConnected,
    getToken,
    setToken,
    ensureToken,
    setPublicReadPermission,
    uploadBlob,
    uploadDataUrl,
    downloadFileBlob
  };
})(window);
