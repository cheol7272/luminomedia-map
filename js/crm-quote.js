import { escapeHtml, formatNumber, showToast } from './config.js';
import { sb } from './supabase-client.js?v=20261231a';
import { getInstallLocationForItem } from './drive-photos.js';

const CRM_APP_URL = 'https://cheol7272.github.io/adflow-crm/';

// 숫자 → 한글 금액 표기 (루미노미디어 CRM 견적서 동일)
export function numberToKoreanWon(num) {
  const n = Math.round(Number(num) || 0);
  if (n === 0) return '영';
  const digits = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
  const small = ['', '십', '백', '천'];
  const big = ['', '만', '억', '조'];
  let out = '';
  let groupIdx = 0;
  let rem = Math.abs(n);
  while (rem > 0) {
    const part = rem % 10000;
    if (part > 0) {
      let pStr = '';
      let p = part;
      for (let i = 0; i < 4 && p > 0; i++) {
        const d = p % 10;
        if (d > 0) {
          const dg = (d === 1 && i > 0) ? '' : digits[d];
          pStr = dg + small[i] + pStr;
        }
        p = Math.floor(p / 10);
      }
      out = pStr + big[groupIdx] + out;
    }
    rem = Math.floor(rem / 10000);
    groupIdx++;
  }
  return (n < 0 ? '마이너스 ' : '') + out;
}

function formatKoreanDate(isoDate) {
  if (!isoDate) return '';
  const m = String(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return isoDate;
  return `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일`;
}

function formatBytesShort(bytes) {
  const b = Number(bytes || 0);
  if (!b) return '';
  if (b < 1024 * 1024) return `${Math.round(b / 1024)}KB`;
  return `${(b / (1024 * 1024)).toFixed(1)}MB`;
}

function proposalFileIcon(p) {
  const s = String((p?.file_name || p?.fileName || '') + ' ' + (p?.mime_type || p?.mimeType || '')).toLowerCase();
  if (s.includes('pdf')) return '📕';
  if (s.includes('ppt') || s.includes('presentation')) return '📊';
  if (s.includes('xls') || s.includes('sheet')) return '📗';
  if (s.includes('doc') || s.includes('word')) return '📘';
  if (s.includes('image') || /\.(png|jpe?g|webp)/.test(s)) return '🖼️';
  return '📎';
}

function blobToBase64Raw(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('파일 변환 실패'));
    reader.readAsDataURL(blob);
  });
}

// CRM 사용자 프로필 + 회사 설정 + 제안서 + 거래처(리드) 로드
export async function fetchCrmContext(user) {
  const defaultSettings = {
    agency_name: '루미노미디어',
    ceo_name: '강철',
    business_number: '688-25-02102',
    address: '서울시 도봉구 도봉로 152가길 54, 3층',
    phone: '1566-5872',
    email: 'ktemplar@kakao.com',
    bank_account: '기업은행 008-177472-01-010 루미노미디어',
    vat_included_by_default: false,
    quote_template: {},
  };
  if (!user) {
    return { profile: null, settings: defaultSettings, proposals: [], leads: [] };
  }

  const [profRes, setRes, propRes, leadRes] = await Promise.all([
    sb.from('user_profiles').select('*').eq('user_id', user.id).maybeSingle(),
    sb.from('user_settings').select('*').eq('user_id', user.id).maybeSingle(),
    sb.from('proposals').select('*').eq('user_id', user.id).order('updated_at', { ascending: false }).limit(50),
    sb.from('leads').select('id,company,contact_name,phone,email,stage').eq('user_id', user.id).order('updated_at', { ascending: false }).limit(100),
  ]);

  return {
    profile: profRes.data || null,
    settings: setRes.data ? { ...defaultSettings, ...setRes.data } : defaultSettings,
    proposals: propRes.data || [],
    leads: leadRes.data || [],
  };
}

function getQuoteTemplate(settings) {
  const saved = (settings?.quote_template && typeof settings.quote_template === 'object')
    ? settings.quote_template
    : {};
  return {
    docTitle: saved.docTitle || '견 적 서',
    docSubtitle: saved.docSubtitle || 'OFFER',
    defaultSubtitle: saved.defaultSubtitle || '단가 견적',
    sectionTitle: saved.sectionTitle || '홍보비용',
    themeColor: saved.themeColor || '#1d317a',
    defaultPaymentTerms: saved.defaultPaymentTerms || 'VAT 포함',
    defaultValidDays: Number(saved.defaultValidDays || 14),
    defaultNotes: saved.defaultNotes || '',
    footerNote: saved.footerNote || '',
    cols: {
      col1: saved.cols?.col1 || '지점',
      col2: saved.cols?.col2 || '매체명',
      col3: saved.cols?.col3 || '규격',
      col4: saved.cols?.col4 || '기간(월)',
      col5: saved.cols?.col5 || '단가',
      col6: saved.cols?.col6 || '합계',
      col7: saved.cols?.col7 || '비고',
    },
  };
}

// 장바구니 → 루미노미디어 견적서 항목 + [별첨] 엘리베이터 리스트 생성
function buildCartQuoteItems(cart, notesIndex, mode = 'grouped', overrideMonths = null, customPeriodLabel = '') {
  const items = [];
  const resolveMonths = (m) => (overrideMonths && overrideMonths > 0 ? overrideMonths : (Number(m) || 1));
  const formatPeriodText = (m) => (customPeriodLabel && customPeriodLabel.trim() ? customPeriodLabel.trim() : `${m}개월`);

  if (mode === 'grouped') {
    const byMedia = new Map();
    for (const { item, months } of cart) {
      const m = resolveMonths(months);
      const key = `${item.media_name}__${m}`;
      if (!byMedia.has(key)) {
        byMedia.set(key, {
          mediaName: item.media_name,
          months: m,
          count: 0,
          totalDevices: 0,
          totalHouseholds: 0,
          monthlySum: 0,
        });
      }
      const g = byMedia.get(key);
      g.count += 1;
      g.totalDevices += Number(item.device_count || 0);
      g.totalHouseholds += Number(item.households || 0);
      g.monthlySum += Number(item.monthly_price_15s || 0);
    }
    for (const g of byMedia.values()) {
      const periodLabel = formatPeriodText(g.months);
      items.push({
        branch: `${g.count}개 단지`,
        name: g.mediaName,
        spec: g.totalDevices > 0 ? `${formatNumber(g.totalDevices)}대` : '15초',
        period: periodLabel,
        unitPrice: g.monthlySum,
        qty: g.months,
        amount: Math.round(g.monthlySum * g.months),
        note: g.totalHouseholds > 0 ? `총 ${formatNumber(g.totalHouseholds)}세대 · 별첨 리스트 참조` : '별첨 리스트 참조',
      });
    }
  } else {
    for (const { item, months } of cart) {
      const m = resolveMonths(months);
      const unitAmt = Number(item.monthly_price_15s || 0);
      const periodLabel = formatPeriodText(m);
      const loc = getInstallLocationForItem(notesIndex, item);
      items.push({
        branch: [item.region_sigungu, item.region_dong].filter(Boolean).join(' ') || item.region_sido || '',
        name: `${item.media_name} · ${item.name}`,
        spec: item.device_count ? `${item.device_count}대` : '15초',
        period: periodLabel,
        unitPrice: unitAmt,
        qty: m,
        amount: Math.round(unitAmt * m),
        note: loc || item.install_status_label || '',
      });
    }
  }

  // [별첨] 엘리베이터 리스트 (TSV 형태 — CRM renderApartmentListHtml 100% 호환!)
  const header = ['번호', '매체명', '단지명', '지역', '주소', '세대수', '설치대수', '설치위치', '기간', '금액(VAT별도)'].join('\t');
  const lines = cart.map(({ item, months }, idx) => {
    const m = resolveMonths(months);
    const unitAmt = Number(item.monthly_price_15s || 0);
    const periodLabel = formatPeriodText(m);
    const region = [item.region_sido, item.region_sigungu, item.region_dong].filter(Boolean).join(' ');
    const loc = getInstallLocationForItem(notesIndex, item) || '-';
    return [
      idx + 1,
      item.media_name,
      item.name,
      region,
      item.address_road || item.address_jibun || '',
      item.households ? `${formatNumber(item.households)}` : '-',
      item.device_count ? `${formatNumber(item.device_count)}대` : '-',
      loc,
      periodLabel,
      `${formatNumber(Math.round(unitAmt * m))}원`,
    ].join('\t');
  });

  return {
    items,
    apartmentListText: [header, ...lines].join('\n'),
  };
}

function renderApartmentListHtml(text) {
  if (!text || !text.trim()) return '';
  const rows = text.trim().split(/\r?\n/).map(line => (line.includes('\t') ? line.split('\t') : line.split(',')));
  if (!rows.length) return '';
  const header = rows[0];
  const body = rows.slice(1);
  return `
    <div class="offer-page-break">
      <div class="offer-section-bar">
        <span>[별첨] 엘리베이터·단지 매체 리스트</span>
        <span style="font-size:11px;font-weight:600;">총 ${body.length}개 단지</span>
      </div>
      <table class="offer-table" style="font-size:10px;">
        <thead><tr>${header.map(h => `<th>${escapeHtml(h.trim())}</th>`).join('')}</tr></thead>
        <tbody>
          ${body.map(r => `<tr>${r.map((c, ci) => {
            const align = ci === 0 ? 'center' : (ci === 5 || ci === 6 || ci === 9 ? 'right' : 'left');
            return `<td style="text-align:${align};white-space:${ci === 9 || ci === 0 ? 'nowrap' : 'normal'};">${escapeHtml(c.trim())}</td>`;
          }).join('')}</tr>`).join('')}
        </tbody>
      </table>
    </div>
  `;
}

// 루미노미디어 CRM 동일 견적서 HTML 렌더링
export function buildQuoteDocHtml(q, settings) {
  const s = settings || {};
  const tpl = getQuoteTemplate(s);
  const items = (q.items || []).slice();
  while (items.length < 6) items.push({});
  const total = Math.round(Number(q.totalAmount || 0));
  const agencyName = s.agency_name || '루미노미디어';
  const stampLabel = agencyName.slice(0, 4);
  const themeColor = tpl.themeColor || '#1d317a';
  const vatLabel = q.vatIncluded ? 'VAT포함' : 'VAT별도';

  return `
    <div class="quote-doc" style="--qt-theme:${escapeHtml(themeColor)};">
      <div class="offer-title-wrap" style="display:flex;align-items:center;justify-content:center;">
        <div class="offer-title" style="color:${escapeHtml(themeColor)};border-bottom-color:${escapeHtml(themeColor)};">
          ${escapeHtml(tpl.docTitle)}${tpl.docSubtitle ? ` / ${escapeHtml(tpl.docSubtitle)}` : ''}
        </div>
        <img src="./luminos-logo.png" alt="LUMINOS Media" style="position:absolute;right:0;top:50%;transform:translateY(-50%);height:32px;object-fit:contain;" onerror="this.style.display='none';" />
      </div>

      <div class="offer-grid-top">
        <table class="offer-table">
          <tr>
            <th style="width:42%;">견적일자/OFFER DATE</th>
            <td>${escapeHtml(formatKoreanDate(q.issueDate) || q.issueDate)}</td>
          </tr>
          <tr>
            <th>견적발행번호/OFFER NO.</th>
            <td><strong>${escapeHtml(q.quoteNumber)}</strong></td>
          </tr>
          <tr>
            <td class="offer-client-big">${escapeHtml(q.company || '(수신 업체명)')}</td>
            <td style="text-align:center;font-weight:800;font-size:13px;">(귀 중)</td>
          </tr>
          <tr>
            <td colspan="2" style="text-align:center;background:#fafbfe;font-weight:700;padding:6px;">${escapeHtml(q.title || '옥외광고 매체 견적')}</td>
          </tr>
          <tr>
            <th>담당자</th>
            <td>${escapeHtml(q.contactName || '-')}</td>
          </tr>
          <tr>
            <th>TEL 전 화 번 호</th>
            <td>${escapeHtml(q.contactPhone || '')}</td>
          </tr>
          <tr>
            <th>E-MAIL</th>
            <td>${escapeHtml(q.contactEmail || '')}</td>
          </tr>
        </table>

        <table class="offer-table">
          <tr>
            <td rowspan="7" class="offer-vert-label">공<br/>급<br/>자</td>
            <th style="width:32%;">상 호</th>
            <td><strong>${escapeHtml(agencyName)}</strong><span class="offer-stamp">${escapeHtml(stampLabel)}<br/>직인</span></td>
          </tr>
          <tr>
            <th>사업자번호</th>
            <td>${escapeHtml(s.business_number || '688-25-02102')}</td>
          </tr>
          <tr>
            <th>업 태 / 업 종</th>
            <td>서비스업 / 광고대행</td>
          </tr>
          <tr>
            <th>본 점 소 재 지</th>
            <td>${escapeHtml(s.address || '서울시 도봉구 도봉로 152가길 54, 3층')}</td>
          </tr>
          <tr>
            <th>TEL 전화번호</th>
            <td>${escapeHtml(s.phone || '1566-5872')}</td>
          </tr>
          <tr>
            <th>견 적 담 당 자</th>
            <td>${escapeHtml(s.ceo_name ? `${s.ceo_name} 대표` : '강철 대표')} (${escapeHtml(s.phone || '1566-5872')})</td>
          </tr>
          <tr>
            <th>입 금 계 좌</th>
            <td style="font-size:10.5px;">${escapeHtml(s.bank_account || '기업은행 008-177472-01-010 루미노미디어')}</td>
          </tr>
        </table>
      </div>

      <table class="offer-price-bar">
        <tr>
          <th>견적금액 / OFFER PRICE</th>
          <td>금 ${numberToKoreanWon(total)} 원 정 (₩${total.toLocaleString('ko-KR')})*</td>
          <td class="offer-price-vat">${vatLabel}</td>
        </tr>
      </table>
      <div style="text-align:right;font-size:11px;color:#555;margin:-8px 0 8px;">
        공급가액 ${formatNumber(q.supplyAmount)}원${q.vatIncluded ? ` + 부가세 ${formatNumber(q.vatAmount)}원` : ' (VAT 별도)'}${q.discount > 0 ? ` · 추가 할인 ${q.discountPercent > 0 ? `${q.discountPercent}% ` : ''}(-${formatNumber(q.discount)}원)` : ''} · 유효기간: ${escapeHtml(q.validUntil || '')}
      </div>

      <div class="offer-section-bar" style="background:${escapeHtml(themeColor)};color:#fff;padding:5px 10px;border-radius:4px 4px 0 0;">
        <span>${escapeHtml(tpl.sectionTitle)}</span>
        <span style="font-size:11px;font-weight:700;">(${vatLabel})</span>
      </div>
      <table class="offer-table">
        <thead>
          <tr>
            <th style="width:12%;">${escapeHtml(tpl.cols.col1)}</th>
            <th style="width:18%;">${escapeHtml(tpl.cols.col2)}</th>
            <th style="width:9%;">${escapeHtml(tpl.cols.col3)}</th>
            <th style="width:10%;">${escapeHtml(tpl.cols.col4)}</th>
            <th style="width:14%;">${escapeHtml(tpl.cols.col5)}</th>
            <th style="width:15%;">${escapeHtml(tpl.cols.col6)}</th>
            <th style="width:22%;">${escapeHtml(tpl.cols.col7)}</th>
          </tr>
        </thead>
        <tbody>
          ${items.map(it => {
            const amt = Math.round(Number(it.amount || 0));
            const up = it.unitPrice !== undefined && it.unitPrice !== '' && !Number.isNaN(Number(it.unitPrice))
              ? Number(it.unitPrice).toLocaleString('ko-KR')
              : escapeHtml(it.unitPrice || '');
            return `
              <tr style="height:26px;">
                <td style="text-align:center;">${escapeHtml(it.branch || '')}</td>
                <td style="text-align:center;">${escapeHtml(it.name || '')}</td>
                <td style="text-align:center;">${escapeHtml(it.spec || '')}</td>
                <td style="text-align:center;">${escapeHtml(it.period || '')}</td>
                <td style="text-align:right;">${up}</td>
                <td style="text-align:right;font-weight:700;">${amt > 0 ? amt.toLocaleString('ko-KR') + ' *' : ''}</td>
                <td style="text-align:center;">${escapeHtml(it.note || '')}</td>
              </tr>
            `;
          }).join('')}
          ${q.discount > 0 ? `
          <tr style="background:#fff5f5;color:#b91c1c;font-weight:700;">
            <td colspan="5" style="text-align:center;">추가 할인${q.discountPercent > 0 ? ` (${q.discountPercent}%)` : ''}</td>
            <td style="text-align:right;">-${Math.round(Number(q.discount || 0)).toLocaleString('ko-KR')} *</td>
            <td style="text-align:center;">전체 금액 자동 차감</td>
          </tr>` : ''}
          ${q.vatIncluded && q.vatAmount > 0 ? `
          <tr style="background:#fafbfe;color:#334155;">
            <td colspan="5" style="text-align:center;">부가가치세 (VAT 10%)</td>
            <td style="text-align:right;">${Math.round(Number(q.vatAmount || 0)).toLocaleString('ko-KR')} *</td>
            <td style="text-align:center;">공급가액의 10%</td>
          </tr>` : ''}
          <tr style="background:#f2f4f8;font-weight:900;">
            <td colspan="5" style="text-align:center;letter-spacing:0.25em;">합 계 (${vatLabel})</td>
            <td style="text-align:right;">${total.toLocaleString('ko-KR')} *</td>
            <td></td>
          </tr>
        </tbody>
      </table>

      <div class="offer-notes-box">
        <div class="offer-notes-title">비고사항</div>
        <div>${escapeHtml(q.notes || '')}</div>
      </div>
      <div style="text-align:right;font-size:10.5px;color:#666;margin-top:8px;">
        발신: ${escapeHtml(agencyName)} ${escapeHtml(s.email || 'ktemplar@kakao.com')}
        ${tpl.footerNote ? `<div style="margin-top:3px;color:#444;">${escapeHtml(tpl.footerNote)}</div>` : ''}
      </div>
      ${renderApartmentListHtml(q.apartmentListText)}
    </div>
  `;
}

// 메일 / 카톡 공유용 견적서 텍스트 (루미노미디어 CRM 포맷 동일 + 제안서 링크 포함)
export function buildQuoteShareText(q, settings, linkProposals = []) {
  const s = settings || {};
  const agencyName = s.agency_name || '루미노미디어';
  const total = Math.round(Number(q.totalAmount || 0));
  const vatLabel = q.vatIncluded ? 'VAT포함' : 'VAT별도';

  const propSection = (Array.isArray(linkProposals) && linkProposals.length > 0)
    ? [
        '',
        '■ 첨부 제안서 링크',
        ...linkProposals.map(p => `• ${p.title || p.file_name}: ${p.drive_url || ''}`),
      ]
    : [];

  return [
    `안녕하세요, ${agencyName} ${s.ceo_name || '강철'}입니다.`,
    `요청하신 옥외광고 매체 견적서를 아래와 같이 송부드립니다.`,
    '',
    `■ 견 적 서 / OFFER (${q.quoteNumber})`,
    `• 수신: ${q.company || ''} ${q.contactName || ''} 귀중`,
    `• 견적일자: ${formatKoreanDate(q.issueDate) || q.issueDate}`,
    `• 견적제목: ${q.title}`,
    q.adPeriod ? `• 집행기간: ${q.adPeriod}` : '',
    q.discount > 0 ? `• 추가 할인: ${q.discountPercent > 0 ? `${q.discountPercent}% ` : ''}(-${formatNumber(q.discount)}원 자동 차감)` : '',
    `• 견적금액: 금 ${numberToKoreanWon(total)} 원 정 (₩${total.toLocaleString('ko-KR')}) [${vatLabel}]`,
    '',
    '■ 세부 내역',
    ...(q.items || []).map(it => {
      const amt = Math.round(Number(it.amount || 0));
      const head = [it.branch, it.name, it.spec, it.period].filter(Boolean).join(' / ');
      return `· ${head}: ${amt.toLocaleString('ko-KR')}원 ${it.note ? '(' + it.note + ')' : ''}`;
    }),
    '',
    q.cartSummaryText ? `■ 대상 단지 목록\n${q.cartSummaryText}` : '',
    '',
    q.notes ? `■ 비고사항\n${q.notes}` : '',
    ...propSection,
    '',
    `${agencyName} | 사업자번호 ${s.business_number || '688-25-02102'}`,
    `주소: ${s.address || '서울시 도봉구 도봉로 152가길 54, 3층'}`,
    `광고문의: ${s.phone || '1566-5872'} | 이메일: ${s.email || 'ktemplar@kakao.com'}`,
  ].filter(v => v !== undefined && v !== null).join('\n');
}

// 장바구니 → 엑셀 Base64 (Gmail 첨부파일용)
function buildCartExcelAttachment(cart, notesIndex, company, overrideMonths = null, discountPercent = 0) {
  if (!window.XLSX || !cart.length) return null;
  const rows = cart.map(({ item, months }, idx) => {
    const m = overrideMonths && overrideMonths > 0 ? overrideMonths : (Number(months) || 1);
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
      '설치위치': getInstallLocationForItem(notesIndex, item) || '',
      '단가기준': '월',
      '15초 월 단가': item.price_text || unitAmt,
      '집행기간(개월)': m,
      '예상금액(VAT별도)': unitAmt * m,
      '비고': item.remarks || '',
    };
  });
  const subtotal = rows.reduce((a, r) => a + (Number(r['예상금액(VAT별도)']) || 0), 0);
  const pct = Math.min(100, Math.max(0, Number(discountPercent) || 0));
  const discAmt = Math.round(subtotal * (pct / 100));
  rows.push({ '번호': '소계', '매체명': `총 ${cart.length}개 단지`, '예상금액(VAT별도)': subtotal });
  if (discAmt > 0) {
    rows.push({ '번호': '추가할인', '매체명': `${pct}% 자동 차감`, '예상금액(VAT별도)': -discAmt });
    rows.push({ '번호': '최종합계', '매체명': '할인 적용 후 공급가액', '예상금액(VAT별도)': Math.max(0, subtotal - discAmt) });
  }
  const ws = window.XLSX.utils.json_to_sheet(rows);
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, ws, '매체_견적_리스트');
  const b64 = window.XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
  const safeComp = (company || '루미노미디어').replace(/[\\/:*?"<>|]/g, '_');
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return {
    filename: `${safeComp}_매체견적리스트_${today}.xlsx`,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64: b64,
  };
}

// ============================================================================
// 견적서 작성 · 제안서 첨부 · CRM 저장 · 발송 통합 모달
// ============================================================================
export async function openCrmQuoteModal({ cart, notesIndex, user, onNeedLogin }) {
  if (!cart || !cart.length) {
    showToast('견적서를 작성할 매체를 먼저 장바구니에 담아주세요.', 'warning');
    return;
  }

  const modal = document.getElementById('quote-modal');
  const bodyEl = document.getElementById('quote-modal-body');
  const footerEl = document.getElementById('quote-modal-footer');
  if (!modal || !bodyEl || !footerEl) return;

  modal.classList.add('open');
  bodyEl.innerHTML = `<div class="sidebar-empty">루미노미디어 CRM 설정과 제안서 목록을 불러오는 중...</div>`;
  footerEl.innerHTML = `<button type="button" class="btn btn-outline" data-close="quote-modal">닫기</button>`;

  const crm = await fetchCrmContext(user);
  const today = new Date().toISOString().slice(0, 10);
  const validDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const quoteNumber = `QT-${today.replace(/-/g, '')}-${String(Math.floor(100 + Math.random() * 900))}`;
  const defaultTitle = `엘리베이터·아파트 옥외광고 매체 제안 (${cart.length}개 단지)`;
  const defaultNotes = [
    '1. 상기 견적은 매체사 사정에 따라 구좌 및 단가가 변동될 수 있습니다.',
    '2. 영상 소재 제작비는 별도이며, 송출 개시 5영업일 전까지 영상 전달이 필요합니다.',
    `3. 입금 계좌: ${crm.settings.bank_account || '기업은행 008-177472-01-010 루미노미디어'}`,
  ].join('\n');

  const leadsOpts = `<option value="">-- 직접 입력 (또는 CRM 거래처 선택) --</option>` +
    crm.leads.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.company)}${l.contact_name ? ` (${escapeHtml(l.contact_name)})` : ''}</option>`).join('');

  const loginHint = user
    ? `<span class="badge badge-success">✓ 루미노미디어 CRM 연동됨 (${escapeHtml(crm.profile?.display_name || user.email)})</span>`
    : `<span class="badge badge-scheduled">비로그인 — <a href="#" id="qt-inline-login" style="text-decoration:underline;font-weight:800;">로그인</a>하면 CRM 거래처·제안서·견적함 자동 연동</span>`;

  const proposalsHtml = crm.proposals.length > 0
    ? crm.proposals.map((p, idx) => {
        const overLimit = Number(p.file_size || 0) > 15 * 1024 * 1024 || !p.drive_file_id;
        return `
          <label class="qt-prop-row">
            <input type="checkbox" class="qt-prop-chk" value="${escapeHtml(p.id)}" ${idx === 0 ? 'checked' : ''} />
            <span>${proposalFileIcon(p)}</span>
            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
              <strong>${escapeHtml(p.title || p.file_name)}</strong>
              ${p.file_size ? `<span class="text-muted"> (${formatBytesShort(p.file_size)})</span>` : ''}
            </span>
            <span class="badge ${overLimit ? 'badge-scheduled' : 'badge-success'}">${overLimit ? '링크 첨부' : '파일 첨부'}</span>
          </label>
        `;
      }).join('')
    : `<div class="text-sm text-muted" style="padding:6px 0;">
         CRM에 등록된 제안서가 없습니다. <a href="${CRM_APP_URL}" target="_blank" rel="noopener" style="color:var(--primary);text-decoration:underline;">루미노미디어 CRM → 견적·제안서 관리</a>에서 등록하거나, 아래에 구글 드라이브 제안서 링크를 직접 입력할 수 있습니다.
       </div>`;

  bodyEl.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
      ${loginHint}
      <a href="${CRM_APP_URL}" target="_blank" rel="noopener" class="btn btn-outline btn-xs">📊 루미노미디어 CRM 열기 ↗</a>
    </div>

    <!-- 입력 폼 -->
    <div class="qt-form-box">
      <div class="qt-form-grid">
        <div>
          <label class="filter-group-label">CRM 거래처 불러오기</label>
          <select id="qt-lead-select" class="select select-sm">${leadsOpts}</select>
        </div>
        <div>
          <label class="filter-group-label">수신 업체명 (귀중) *</label>
          <input type="text" id="qt-company" class="input input-sm" placeholder="예: 삼성전자 / OO병원" />
        </div>
        <div>
          <label class="filter-group-label">담당자명</label>
          <input type="text" id="qt-contact-name" class="input input-sm" placeholder="예: 홍길동 팀장" />
        </div>
        <div>
          <label class="filter-group-label">수신자 이메일 *</label>
          <input type="email" id="qt-contact-email" class="input input-sm" placeholder="client@company.com" />
        </div>
        <div>
          <label class="filter-group-label">연락처</label>
          <input type="text" id="qt-contact-phone" class="input input-sm" placeholder="010-0000-0000" />
        </div>
        <div>
          <label class="filter-group-label">견적 제목</label>
          <input type="text" id="qt-title" class="input input-sm" value="${escapeHtml(defaultTitle)}" />
        </div>
        <div>
          <label class="filter-group-label">표시 방식</label>
          <select id="qt-item-mode" class="select select-sm">
            <option value="grouped" selected>매체별 요약 + 별첨 단지 리스트 (추천)</option>
            <option value="detailed">단지별 전체 항목 표시</option>
          </select>
        </div>
      </div>

      <!-- 집행 개월 수 선택 -->
      <div class="qt-period-box">
        <div class="qt-subpanel-head">
          <span>📅 집행 기간(개월 수) 선택</span>
          <span class="text-muted" id="qt-period-hint">모든 매체 1개월 단위 통일</span>
        </div>
        <div class="qt-chip-row" id="qt-months-chips">
          <button type="button" class="qt-chip-btn active" data-months="0">장바구니 기준</button>
          <button type="button" class="qt-chip-btn" data-months="1">1개월</button>
          <button type="button" class="qt-chip-btn" data-months="2">2개월</button>
          <button type="button" class="qt-chip-btn" data-months="3">3개월</button>
          <button type="button" class="qt-chip-btn" data-months="6">6개월</button>
          <button type="button" class="qt-chip-btn" data-months="12">12개월</button>
          <button type="button" class="qt-chip-btn" data-months="custom">기타</button>
        </div>
        <div id="qt-months-custom-wrap" style="display:none;margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);gap:8px;flex-wrap:wrap;align-items:center;">
          <div class="qt-inline-input-wrap" style="margin-left:0;">
            <span style="font-size:12px;color:var(--text-muted);">직접 입력:</span>
            <input type="number" id="qt-months-custom" class="input input-sm" min="0.5" max="60" step="0.5" placeholder="예: 4" style="width:76px;text-align:right;" />
            <span>개월</span>
          </div>
          <input type="text" id="qt-period-custom-text" class="input input-sm" style="flex:1;min-width:180px;" placeholder="기간 표기 직접 입력 (선택 · 예: 2주, 45일, 2027.01~04)" />
        </div>
      </div>

      <!-- 개월 수 선택 하단: 추가 할인 (%) 탭 -->
      <div class="qt-discount-box">
        <div class="qt-subpanel-head">
          <span>💸 추가 할인 (%)</span>
          <span id="qt-discount-live-summary" class="qt-discount-badge">할인 미적용 (0%)</span>
        </div>
        <div class="qt-chip-row" id="qt-discount-chips">
          <button type="button" class="qt-chip-btn active" data-pct="0">0%</button>
          <button type="button" class="qt-chip-btn" data-pct="5">5%</button>
          <button type="button" class="qt-chip-btn" data-pct="10">10%</button>
          <button type="button" class="qt-chip-btn" data-pct="15">15%</button>
          <button type="button" class="qt-chip-btn" data-pct="20">20%</button>
          <div class="qt-inline-input-wrap">
            <input type="number" id="qt-discount-pct" class="input input-sm" value="0" min="0" max="100" step="0.5" style="width:74px;text-align:right;" />
            <span>%</span>
          </div>
        </div>
      </div>

      <div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;align-items:center;">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;cursor:pointer;">
          <input type="checkbox" id="qt-vat-included" checked /> VAT 포함 (10%)
        </label>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;cursor:pointer;">
          <input type="checkbox" id="qt-attach-excel" checked /> 장바구니 엑셀(.xlsx) 함께 첨부 (Gmail 발송 시)
        </label>
      </div>

      <div style="margin-top:10px;">
        <label class="filter-group-label">비고사항</label>
        <textarea id="qt-notes" class="textarea" rows="2" style="font-size:12.5px;">${escapeHtml(defaultNotes)}</textarea>
      </div>
    </div>

    <!-- 제안서 첨부 선택 (루미노미디어 CRM proposals 테이블 연동) -->
    <div class="qt-proposal-box">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:800;cursor:pointer;">
          <input type="checkbox" id="qt-include-proposal" ${crm.proposals.length ? 'checked' : ''} />
          📎 제안서 포함해서 발송하기 (CRM 제안서 ${crm.proposals.length}건)
        </label>
      </div>
      <div id="qt-proposal-list-wrap" style="display:flex;flex-direction:column;gap:6px;">
        ${proposalsHtml}
        <div style="display:flex;gap:6px;margin-top:4px;">
          <input type="url" id="qt-extra-proposal-url" class="input input-sm" placeholder="추가 제안서 구글 드라이브 공유 링크 (선택)" />
          <input type="text" id="qt-extra-proposal-title" class="input input-sm" style="width:180px;" placeholder="제안서명 (예: 회사소개서)" />
        </div>
      </div>
    </div>

    <!-- 실시간 루미노미디어 견적서 미리보기 -->
    <div style="margin-top:14px;">
      <div class="filter-group-label">
        <span>📄 루미노미디어 견적서 실시간 미리보기 (OFFER 양식)</span>
        <span class="text-muted">발송 시 CRM 견적서 목록에 자동 저장됩니다</span>
      </div>
      <div id="qt-live-preview-doc"></div>
    </div>
  `;

  footerEl.innerHTML = `
    <button type="button" class="btn btn-outline btn-sm" id="btn-qt-print">🖨️ 인쇄/PDF</button>
    <button type="button" class="btn btn-outline btn-sm" id="btn-qt-copy">📋 본문복사</button>
    <button type="button" class="btn btn-outline btn-sm" id="btn-qt-save-crm">💾 CRM 저장</button>
    <button type="button" class="btn btn-outline btn-sm" id="btn-qt-mailto">✉️ 메일앱</button>
    <button type="button" class="btn btn-primary btn-sm" id="btn-qt-gmail">📨 Gmail 바로 발송</button>
  `;

  let savedQuoteId = `qt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  let selectedMonthsOverride = 0; // 0 = 장바구니 각 항목 개월 유지
  let isCustomPeriodMode = false;

  const buildCurrentQuoteObj = () => {
    const mode = document.getElementById('qt-item-mode').value;
    const overrideMonths = selectedMonthsOverride > 0 ? selectedMonthsOverride : null;
    const customPeriodLabel = isCustomPeriodMode
      ? (document.getElementById('qt-period-custom-text')?.value.trim() || '')
      : '';
    const { items, apartmentListText } = buildCartQuoteItems(cart, notesIndex, mode, overrideMonths, customPeriodLabel);
    const rawSub = items.reduce((acc, it) => acc + Math.round(Number(it.amount || 0)), 0);
    const discountPercent = Math.min(100, Math.max(0, Number(document.getElementById('qt-discount-pct')?.value) || 0));
    const discount = Math.round(rawSub * (discountPercent / 100));
    const supplyAmount = Math.max(0, rawSub - discount);
    const vatIncluded = document.getElementById('qt-vat-included').checked;
    const vatAmount = vatIncluded ? Math.round(supplyAmount * 0.1) : 0;
    const totalAmount = supplyAmount + vatAmount;
    const rawTotalWithVat = vatIncluded ? Math.round(rawSub * 1.1) : rawSub;

    const adPeriodText = customPeriodLabel
      ? `${customPeriodLabel} (총 ${cart.length}개 단지)`
      : (overrideMonths
          ? `${overrideMonths}개월 (총 ${cart.length}개 단지)`
          : (() => {
              const uniq = Array.from(new Set(cart.map(c => Number(c.months) || 1)));
              return uniq.length === 1 ? `${uniq[0]}개월 (총 ${cart.length}개 단지)` : `총 ${cart.length}개 단지`;
            })());

    const cartSummaryText = cart.slice(0, 30).map(({ item, months }, idx) => {
      const m = overrideMonths || Number(months) || 1;
      const pTxt = customPeriodLabel || `${m}개월`;
      return `${idx + 1}. [${item.media_name}] ${item.name} (${item.region_sigungu || ''} · ${item.device_count ? item.device_count + '대' : '15초'} · ${pTxt})`;
    }).join('\n') + (cart.length > 30 ? `\n... 외 ${cart.length - 30}개 단지` : '');

    return {
      id: savedQuoteId,
      quoteNumber,
      leadId: document.getElementById('qt-lead-select').value || '',
      company: document.getElementById('qt-company').value.trim(),
      contactName: document.getElementById('qt-contact-name').value.trim(),
      contactEmail: document.getElementById('qt-contact-email').value.trim(),
      contactPhone: document.getElementById('qt-contact-phone').value.trim(),
      title: document.getElementById('qt-title').value.trim() || defaultTitle,
      issueDate: today,
      validUntil: validDate,
      adPeriod: adPeriodText,
      paymentTerms: vatIncluded ? 'VAT 포함' : 'VAT 별도',
      vatIncluded,
      rawSub,
      rawTotalWithVat,
      discountPercent,
      discount,
      items,
      supplyAmount,
      vatAmount,
      totalAmount,
      notes: document.getElementById('qt-notes').value,
      apartmentListText,
      cartSummaryText,
    };
  };

  const getSelectedProposals = () => {
    if (!document.getElementById('qt-include-proposal')?.checked) return [];
    const ids = Array.from(bodyEl.querySelectorAll('.qt-prop-chk:checked')).map(el => el.value);
    const selected = crm.proposals.filter(p => ids.includes(p.id));
    const extraUrl = document.getElementById('qt-extra-proposal-url')?.value.trim();
    if (extraUrl) {
      selected.push({
        id: 'extra',
        title: document.getElementById('qt-extra-proposal-title')?.value.trim() || '매체 제안서',
        file_name: '제안서',
        drive_url: extraUrl,
        drive_file_id: '',
        file_size: 0,
      });
    }
    return selected;
  };

  const refreshPreview = () => {
    const q = buildCurrentQuoteObj();
    const discSummaryEl = document.getElementById('qt-discount-live-summary');
    if (discSummaryEl) {
      if (q.discountPercent > 0) {
        const diffTotal = q.rawTotalWithVat - q.totalAmount;
        discSummaryEl.textContent = `${q.discountPercent}% 할인 적용 (-${formatNumber(diffTotal)}원) → 최종 ${formatNumber(q.totalAmount)}원`;
        discSummaryEl.classList.add('has-discount');
      } else {
        discSummaryEl.textContent = `할인 미적용 (0%) · 최종 ${formatNumber(q.totalAmount)}원`;
        discSummaryEl.classList.remove('has-discount');
      }
    }
    const periodHintEl = document.getElementById('qt-period-hint');
    if (periodHintEl) {
      const customLbl = isCustomPeriodMode ? (document.getElementById('qt-period-custom-text')?.value.trim() || '') : '';
      if (isCustomPeriodMode) {
        const labelStr = customLbl || (selectedMonthsOverride > 0 ? `${selectedMonthsOverride}개월` : '직접 입력');
        periodHintEl.textContent = `기타 직접 입력 적용 중 (${labelStr})`;
      } else {
        periodHintEl.textContent = selectedMonthsOverride > 0
          ? `전체 ${cart.length}개 단지에 ${selectedMonthsOverride}개월 일괄 적용 중`
          : `장바구니 설정 개월 수 적용 중 (모든 매체 개월 단위)`;
      }
    }
    document.getElementById('qt-live-preview-doc').innerHTML = buildQuoteDocHtml(q, crm.settings);
  };

  // 개월 수 칩 & 기타 직접 입력 바인딩
  const monthsChips = bodyEl.querySelectorAll('#qt-months-chips .qt-chip-btn');
  const monthsCustomWrap = document.getElementById('qt-months-custom-wrap');
  const monthsCustomInput = document.getElementById('qt-months-custom');
  const periodCustomText = document.getElementById('qt-period-custom-text');
  monthsChips.forEach(btn => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.months;
      monthsChips.forEach(b => b.classList.toggle('active', b === btn));
      if (val === 'custom') {
        isCustomPeriodMode = true;
        if (monthsCustomWrap) monthsCustomWrap.style.display = 'flex';
        const curNum = Math.max(0, Math.min(60, Number(monthsCustomInput?.value) || 0));
        selectedMonthsOverride = curNum;
        setTimeout(() => monthsCustomInput?.focus(), 30);
      } else {
        isCustomPeriodMode = false;
        if (monthsCustomWrap) monthsCustomWrap.style.display = 'none';
        selectedMonthsOverride = Number(val) || 0;
      }
      refreshPreview();
    });
  });
  monthsCustomInput?.addEventListener('input', () => {
    const v = Math.max(0, Math.min(60, Number(monthsCustomInput.value) || 0));
    selectedMonthsOverride = v;
    refreshPreview();
  });
  periodCustomText?.addEventListener('input', refreshPreview);

  // 추가 할인 (%) 칩 & 직접 입력 바인딩
  const discChips = bodyEl.querySelectorAll('#qt-discount-chips .qt-chip-btn');
  const discPctInput = document.getElementById('qt-discount-pct');
  discChips.forEach(btn => {
    btn.addEventListener('click', () => {
      const pct = Number(btn.dataset.pct) || 0;
      if (discPctInput) discPctInput.value = String(pct);
      discChips.forEach(b => b.classList.toggle('active', b === btn));
      refreshPreview();
    });
  });
  discPctInput?.addEventListener('input', () => {
    const pct = Math.min(100, Math.max(0, Number(discPctInput.value) || 0));
    discChips.forEach(b => b.classList.toggle('active', Number(b.dataset.pct) === pct));
    refreshPreview();
  });

  // CRM 거래처 선택 시 자동 채우기
  document.getElementById('qt-lead-select').addEventListener('change', (e) => {
    const lead = crm.leads.find(l => l.id === e.target.value);
    if (lead) {
      document.getElementById('qt-company').value = lead.company || '';
      document.getElementById('qt-contact-name').value = lead.contact_name || '';
      document.getElementById('qt-contact-email').value = lead.email || '';
      document.getElementById('qt-contact-phone').value = lead.phone || '';
      refreshPreview();
    }
  });

  ['qt-company', 'qt-contact-name', 'qt-contact-email', 'qt-contact-phone', 'qt-title', 'qt-item-mode', 'qt-vat-included', 'qt-notes'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', refreshPreview);
    document.getElementById(id)?.addEventListener('change', refreshPreview);
  });

  document.getElementById('qt-inline-login')?.addEventListener('click', (e) => {
    e.preventDefault();
    modal.classList.remove('open');
    if (onNeedLogin) onNeedLogin();
  });

  refreshPreview();

  // CRM quotes 테이블에 저장 (루미노미디어 CRM 앱과 100% 동일 스키마)
  const saveQuoteToCrm = async (q, status = 'draft') => {
    if (!user) return false;
    const row = {
      user_id: user.id,
      id: q.id,
      quote_number: q.quoteNumber,
      lead_id: q.leadId || '',
      company: q.company || '(미지정 업체)',
      contact_name: q.contactName || '',
      contact_email: q.contactEmail || '',
      contact_phone: q.contactPhone || '',
      title: q.title,
      issue_date: q.issueDate,
      valid_until: q.validUntil,
      ad_period: q.adPeriod,
      payment_terms: q.paymentTerms,
      status,
      vat_included: q.vatIncluded,
      discount: q.discount,
      items: q.items,
      supply_amount: q.supplyAmount,
      vat_amount: q.vatAmount,
      total_amount: q.totalAmount,
      notes: q.notes + (q.apartmentListText ? `\n\n[별첨 매체 목록]\n${q.cartSummaryText}` : ''),
      sent_at: status === 'sent' ? new Date().toISOString() : '',
      updated_at: new Date().toISOString(),
    };
    const { error } = await sb.from('quotes').upsert(row, { onConflict: 'user_id,id' });
    if (error) {
      // Fallback if PK is id only
      const { error: e2 } = await sb.from('quotes').upsert(row);
      if (e2) throw e2;
    }
    return true;
  };

  // 인쇄 / PDF
  document.getElementById('btn-qt-print').addEventListener('click', () => {
    const q = buildCurrentQuoteObj();
    const w = window.open('', '_blank', 'width=960,height=860');
    if (!w) { showToast('팝업 차단을 해제해 주세요.', 'warning'); return; }
    w.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>${escapeHtml(q.company || '루미노미디어')} 견적서 (${q.quoteNumber})</title>
      <link rel="stylesheet" href="./css/common.css"><link rel="stylesheet" href="./css/map.css">
      <style>body{background:#fff;padding:18px;overflow:auto!important;height:auto!important;display:block!important;}</style>
      </head><body>${buildQuoteDocHtml(q, crm.settings)}<script>window.onload=()=>setTimeout(()=>window.print(),300);<\/script></body></html>`);
    w.document.close();
  });

  // 본문 복사
  document.getElementById('btn-qt-copy').addEventListener('click', async () => {
    const q = buildCurrentQuoteObj();
    const props = getSelectedProposals();
    const txt = buildQuoteShareText(q, crm.settings, props);
    try {
      await navigator.clipboard.writeText(txt);
      showToast(props.length ? '제안서 링크가 포함된 견적서 본문을 복사했습니다!' : '견적서 본문을 복사했습니다!', 'success');
    } catch {
      prompt('아래 내용을 복사하세요:', txt);
    }
  });

  // CRM 저장
  document.getElementById('btn-qt-save-crm').addEventListener('click', async () => {
    if (!user) {
      showToast('CRM에 저장하려면 먼저 루미노미디어 계정으로 로그인해 주세요.', 'warning');
      if (onNeedLogin) onNeedLogin();
      return;
    }
    const q = buildCurrentQuoteObj();
    try {
      await saveQuoteToCrm(q, 'draft');
      showToast(`루미노미디어 CRM 견적함에 저장되었습니다! (${q.quoteNumber})`, 'success', 4000);
    } catch (err) {
      showToast(`CRM 저장 오류: ${err.message}`, 'error');
    }
  });

  // 메일 앱 열기 (mailto:)
  document.getElementById('btn-qt-mailto').addEventListener('click', async () => {
    const q = buildCurrentQuoteObj();
    const props = getSelectedProposals();
    const agencyName = crm.settings.agency_name || '루미노미디어';
    if (user) {
      try { await saveQuoteToCrm(q, 'sent'); } catch (e) { console.warn(e); }
    }
    const subject = encodeURIComponent(`[${agencyName}] ${q.company || '고객사'} ${q.title} 견적서 송부의 건 (${q.quoteNumber})`);
    const body = encodeURIComponent(buildQuoteShareText(q, crm.settings, props));
    const to = encodeURIComponent(q.contactEmail || '');
    window.location.href = `mailto:${to}?subject=${subject}&body=${body}`;
    showToast('메일 앱을 열었습니다. (CRM 견적서 발송 기록 완료)', 'success');
  });

  // Gmail 바로 발송 (제안서 PDF/PPT 파일 첨부 + 장바구니 엑셀 첨부 + CRM 자동 저장!)
  document.getElementById('btn-qt-gmail').addEventListener('click', async (e) => {
    const q = buildCurrentQuoteObj();
    let recipient = q.contactEmail;
    if (!recipient) {
      const asked = prompt('수신자 이메일 주소를 입력해 주세요:', '');
      if (!asked || !asked.trim()) return;
      recipient = asked.trim();
      document.getElementById('qt-contact-email').value = recipient;
      q.contactEmail = recipient;
    }

    if (!window.LuminosGmail?.isConnected()) {
      const goCrm = confirm(
        'Gmail 바로 발송 권한이 아직 연결되지 않았습니다.\n\n' +
        '• 같은 브라우저의 [루미노미디어 CRM 앱 → 설정]에서 구글 계정을 한 번 연결하면 애드맵에서도 바로 발송됩니다.\n' +
        '• 지금 [확인]을 누르면 기본 메일 앱(mailto:)으로 바로 발송할 수 있습니다.'
      );
      if (goCrm) {
        document.getElementById('btn-qt-mailto').click();
      }
      return;
    }

    const btn = e.currentTarget;
    const origTxt = btn.textContent;
    btn.disabled = true;
    btn.textContent = '첨부 준비 중...';

    try {
      const selProps = getSelectedProposals();
      const attachments = [];
      const linkProposals = [];
      let totalBytes = 0;

      // 1. 장바구니 엑셀(.xlsx) 첨부 옵션
      if (document.getElementById('qt-attach-excel')?.checked) {
        const xlsxAtt = buildCartExcelAttachment(cart, notesIndex, q.company, selectedMonthsOverride > 0 ? selectedMonthsOverride : null, q.discountPercent);
        if (xlsxAtt) {
          attachments.push(xlsxAtt);
          totalBytes += Math.round((xlsxAtt.base64.length * 3) / 4);
        }
      }

      // 2. CRM 제안서 파일 첨부 (15MB 이하 실제 첨부, 초과/비연결 시 드라이브 링크 본문 포함)
      for (const p of selProps) {
        const fid = p.drive_file_id || p.driveFileId;
        const fsize = Number(p.file_size || p.fileSize || 0);
        if (fid && window.LuminosGDrive?.isConnected() && (totalBytes + fsize <= 15 * 1024 * 1024)) {
          try {
            btn.textContent = `제안서 첨부 중 (${p.title || p.file_name})...`;
            const blob = await window.LuminosGDrive.downloadFileBlob(fid);
            if (totalBytes + blob.size <= 15 * 1024 * 1024) {
              const b64 = await blobToBase64Raw(blob);
              attachments.push({
                filename: p.file_name || `${p.title || '제안서'}.pdf`,
                mimeType: p.mime_type || blob.type || 'application/octet-stream',
                base64: b64,
              });
              totalBytes += blob.size;
              continue;
            }
          } catch (err) {
            console.warn('드라이브 제안서 다운로드 폴백 -> 링크 첨부:', err);
          }
        }
        if (p.drive_url || p.driveUrl) linkProposals.push(p);
      }

      btn.textContent = 'Gmail 발송 중...';
      const agencyName = crm.settings.agency_name || '루미노미디어';
      const senderEmail = (crm.settings.email || user?.email || 'ktemplar@kakao.com').trim();
      const subject = `[${agencyName}] ${q.company || '고객사'} ${q.title} 견적서 송부의 건 (${q.quoteNumber})`;
      const bodyText = buildQuoteShareText(q, crm.settings, linkProposals);

      await window.LuminosGmail.sendMail({
        to: recipient,
        subject,
        bodyText,
        fromName: agencyName,
        fromEmail: senderEmail,
        replyTo: senderEmail,
        attachments,
      });

      if (user) {
        try { await saveQuoteToCrm(q, 'sent'); } catch (err) { console.warn(err); }
      }

      showToast(`Gmail 발송 완료! (${recipient} · 첨부 ${attachments.length}건${linkProposals.length ? ` · 링크 ${linkProposals.length}건` : ''})`, 'success', 5000);
      modal.classList.remove('open');
    } catch (err) {
      showToast(`Gmail 발송 실패: ${err.message}`, 'error', 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = origTxt;
    }
  });
}
