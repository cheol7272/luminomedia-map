/* 루미노미디어 Gmail Direct Send (REST API)
 * - Reuses the same Google OAuth Client ID as gcal.js / gdrive.js (luminos_gcal_client_id)
 * - Sends quotations directly via Gmail API (scope: https://www.googleapis.com/auth/gmail.send)
 * - Sets From & Reply-To to "루미노미디어 <ktemplar@kakao.com>" (configurable in Settings)
 *   Note: To have Gmail show ktemplar@kakao.com directly as From instead of the signed-in Gmail,
 *   add ktemplar@kakao.com in Gmail -> Settings -> Accounts -> Send mail as.
 *   Reply-To always directs replies to ktemplar@kakao.com immediately.
 */
(function (global) {
  'use strict';

  const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
  const TOKEN_KEY = 'luminos_gmail_token';
  const EXPIRY_KEY = 'luminos_gmail_token_exp';
  const CLIENT_ID_KEY = 'luminos_gcal_client_id';
  const DEFAULT_SENDER_NAME = '루미노미디어';
  const DEFAULT_SENDER_EMAIL = 'ktemplar@kakao.com';

  function getToken() {
    const tok = localStorage.getItem(TOKEN_KEY) || '';
    const exp = Number(localStorage.getItem(EXPIRY_KEY) || 0);
    if (tok && Date.now() < exp - 30000) return tok;
    const gcalTok = localStorage.getItem('luminos_gcal_token') || '';
    const gcalExp = Number(localStorage.getItem('luminos_gcal_token_exp') || 0);
    if (gcalTok && Date.now() < gcalExp - 30000 && localStorage.getItem('luminos_gcal_has_gmail') === '1') {
      return gcalTok;
    }
    return '';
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
    return Boolean(getClientId() && getToken());
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(String(str ?? ''));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function toBase64Url(str) {
    return utf8ToBase64(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function encodeMimeWord(text) {
    const s = String(text ?? '');
    if (/^[\x20-\x7E]*$/.test(s)) return s;
    return `=?UTF-8?B?${utf8ToBase64(s)}?=`;
  }

  function chunkBase64(b64) {
    return (b64.match(/.{1,76}/g) || ['']).join('\r\n');
  }

  function buildRawMessage({ to, subject, bodyText, fromName, fromEmail, replyTo, attachments }) {
    const senderName = (fromName || DEFAULT_SENDER_NAME).trim();
    const senderEmail = (fromEmail || DEFAULT_SENDER_EMAIL).trim();
    const replyEmail = (replyTo || senderEmail).trim();
    const fromHeader = `${encodeMimeWord(senderName)} <${senderEmail}>`;
    const replyHeader = `${encodeMimeWord(senderName)} <${replyEmail}>`;
    const atts = Array.isArray(attachments) ? attachments.filter((a) => a && a.base64) : [];

    if (atts.length === 0) {
      const headers = [
        `From: ${fromHeader}`,
        `Reply-To: ${replyHeader}`,
        `To: ${String(to || '').trim()}`,
        `Subject: ${encodeMimeWord(subject || '')}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="UTF-8"',
        'Content-Transfer-Encoding: base64'
      ];
      const encodedBody = chunkBase64(utf8ToBase64(bodyText || ''));
      return headers.join('\r\n') + '\r\n\r\n' + encodedBody;
    }

    const boundary = '----=_Luminos_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    const parts = [
      `From: ${fromHeader}`,
      `Reply-To: ${replyHeader}`,
      `To: ${String(to || '').trim()}`,
      `Subject: ${encodeMimeWord(subject || '')}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      chunkBase64(utf8ToBase64(bodyText || ''))
    ];
    for (const att of atts) {
      const fname = encodeMimeWord(att.filename || 'proposal.pdf');
      const mime = att.mimeType || 'application/octet-stream';
      parts.push(
        `--${boundary}`,
        `Content-Type: ${mime}; name="${fname}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${fname}"`,
        '',
        chunkBase64(att.base64)
      );
    }
    parts.push(`--${boundary}--`, '');
    return parts.join('\r\n');
  }

  async function sendMail({ to, subject, bodyText, fromName, fromEmail, replyTo, attachments }) {
    const tok = getToken();
    if (!tok) throw new Error('GMAIL_NOT_CONNECTED');
    const recipient = String(to || '').trim();
    if (!recipient) throw new Error('수신자 이메일 주소가 없습니다.');

    const raw = toBase64Url(buildRawMessage({ to: recipient, subject, bodyText, fromName, fromEmail, replyTo, attachments }));
    const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ raw })
    });
    if (res.status === 401) {
      setToken('', 0);
      localStorage.removeItem('luminos_gcal_has_gmail');
      throw new Error('GMAIL_TOKEN_EXPIRED');
    }
    if (res.status === 403) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || 'Gmail API 사용 설정 또는 발송 권한(gmail.send)을 확인한 뒤 다시 연결해 주세요.');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Gmail 발송 실패 (${res.status})`);
    }
    return res.json();
  }

  global.LuminosGmail = {
    GMAIL_SCOPE,
    DEFAULT_SENDER_NAME,
    DEFAULT_SENDER_EMAIL,
    isConnected,
    getToken,
    setToken,
    sendMail
  };
})(window);
