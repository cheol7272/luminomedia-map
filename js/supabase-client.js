import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

// CDN에서 로드된 window.supabase (UMD) 사용
if (!window.supabase) {
  throw new Error('Supabase JS SDK가 로드되지 않았습니다.');
}

export const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

export async function getCurrentUser() {
  const { data: { session } } = await sb.auth.getSession();
  return session?.user ?? null;
}

export async function fetchMyCrmProfile(userId = null) {
  const uid = userId || (await getCurrentUser())?.id;
  if (!uid) return null;
  const { data, error } = await sb
    .from('user_profiles')
    .select('*')
    .eq('user_id', uid)
    .maybeSingle();
  if (error) {
    console.warn('CRM profile fetch error:', error);
    return null;
  }
  return data || null;
}

export async function checkIsAdmin() {
  const user = await getCurrentUser();
  if (!user) return false;
  const { data, error } = await sb.rpc('map_check_is_admin');
  if (error) {
    console.warn('Admin check error:', error);
    return false;
  }
  return Boolean(data);
}

export async function fetchSiteConfig() {
  const { data, error } = await sb
    .from('map_app_settings')
    .select('value')
    .eq('key', 'site_config')
    .maybeSingle();
  if (error || !data?.value) {
    return {
      siteName: '애드맵 (AdMap)',
      subtitle: '아파트·빌딩 옥외광고 매체 지도',
      kakaoJsKey: '',
      defaultLat: 37.5012,
      defaultLng: 127.0396,
      defaultZoom: 13,
      contactPhone: '',
      contactEmail: '',
    };
  }
  return data.value;
}

export async function fetchMediaTypes(includeInactive = false) {
  let q = sb.from('map_media_types').select('*').order('display_order', { ascending: true }).order('id', { ascending: true });
  if (!includeInactive) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}
