// Supabase 공개 설정 (Publishable Key — 브라우저 클라이언트 전용)
export const SUPABASE_URL = 'https://kwxzyyjelwglpvkompwi.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_S4WkL5TspsJ2wtUsi3oQFA_4BvPWq2t';

// 기본 지도 중심 (서울 강남역)
export const DEFAULT_CENTER = { lat: 37.5012, lng: 127.0396, zoom: 13 };

// 포맷팅 유틸
export function formatNumber(n) {
  if (n === null || n === undefined || n === '' || Number.isNaN(Number(n))) return '-';
  return Number(n).toLocaleString('ko-KR');
}

export function formatPrice(n, unit = '월') {
  if (n === null || n === undefined || n === '' || Number.isNaN(Number(n))) return '-';
  return `${Number(n).toLocaleString('ko-KR')}원 / ${unit}`;
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function showToast(message, type = 'info', duration = 3200) {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 260);
  }, duration);
}
