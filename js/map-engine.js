import { escapeHtml } from './config.js';

/**
 * 듀얼 지도 엔진 (Kakao Maps + Roadview / Leaflet + MarkerCluster 자동 전환)
 * - kakaoJsKey가 설정되어 있으면 카카오맵 + 카카오 로드뷰 + 카카오 장소검색 자동 활성화
 * - 미설정 시 Leaflet + MarkerCluster 기본 지도로 즉시 동작 (동일한 커스텀 핀/반경/클러스터링 제공)
 */
export class DualMapEngine {
  constructor(mapElId, roadviewElId, options = {}) {
    this.mapElId = mapElId;
    this.roadviewElId = roadviewElId;
    this.kakaoJsKey = (options.kakaoJsKey || '').trim();
    this.onMarkerGroupClick = options.onMarkerGroupClick || (() => {});
    this.onMapClick = options.onMapClick || (() => {});
    this.onBoundsChange = options.onBoundsChange || (() => {});

    this.mode = 'leaflet'; // 'kakao' | 'leaflet'
    this.map = null;
    this.clusterer = null;
    this.radiusCircle = null;
    this.centerMarker = null;
    this.searchMarker = null;
    this.roadview = null;
    this.roadviewClient = null;
    this.places = null;
    this.geocoder = null;
    this._kakaoOverlays = [];
    this._lastCenter = { lat: options.defaultLat || 37.5012, lng: options.defaultLng || 127.0396 };
  }

  async init(center = { lat: 37.5012, lng: 127.0396, zoom: 13 }) {
    this._lastCenter = { lat: center.lat, lng: center.lng };
    if (this.kakaoJsKey) {
      try {
        await this._loadKakaoSdk(this.kakaoJsKey);
        this._initKakao(center);
        this.mode = 'kakao';
        return this.mode;
      } catch (err) {
        console.warn('Kakao SDK 로드 실패, 기본 지도(Leaflet)로 전환합니다:', err);
      }
    }
    this._initLeaflet(center);
    this.mode = 'leaflet';
    return this.mode;
  }

  _loadKakaoSdk(appKey) {
    return new Promise((resolve, reject) => {
      if (window.kakao && window.kakao.maps && window.kakao.maps.Map) {
        resolve();
        return;
      }
      const script = document.createElement('script');
      script.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(appKey)}&libraries=services,clusterer&autoload=false`;
      script.async = true;
      script.onload = () => {
        if (!window.kakao || !window.kakao.maps) {
          reject(new Error('Kakao Maps 객체를 찾을 수 없습니다.'));
          return;
        }
        window.kakao.maps.load(() => resolve());
      };
      script.onerror = () => reject(new Error('Kakao Maps 스크립트 로드 오류 (키 또는 도메인 등록 확인 필요)'));
      document.head.appendChild(script);
    });
  }

  _initKakao(center) {
    const container = document.getElementById(this.mapElId);
    container.innerHTML = '';
    const kakaoLevel = Math.max(1, Math.min(13, 18 - (center.zoom || 13)));
    this.map = new window.kakao.maps.Map(container, {
      center: new window.kakao.maps.LatLng(center.lat, center.lng),
      level: kakaoLevel,
    });

    const zoomControl = new window.kakao.maps.ZoomControl();
    this.map.addControl(zoomControl, window.kakao.maps.ControlPosition.BOTTOMRIGHT);

    this.clusterer = new window.kakao.maps.MarkerClusterer({
      map: this.map,
      averageCenter: true,
      minLevel: 5,
      disableClickZoom: false,
    });

    this.places = new window.kakao.maps.services.Places();
    this.geocoder = new window.kakao.maps.services.Geocoder();
    this.roadviewClient = new window.kakao.maps.RoadviewClient();

    window.kakao.maps.event.addListener(this.map, 'click', (mouseEvent) => {
      const latlng = mouseEvent.latLng;
      this.onMapClick({ lat: latlng.getLat(), lng: latlng.getLng() });
    });

    window.kakao.maps.event.addListener(this.map, 'idle', () => {
      const b = this.getBounds();
      this.onBoundsChange(b);
    });
  }

  _initLeaflet(center) {
    const container = document.getElementById(this.mapElId);
    container.innerHTML = '';
    this.map = window.L.map(container, {
      center: [center.lat, center.lng],
      zoom: center.zoom || 13,
      zoomControl: false,
    });

    window.L.control.zoom({ position: 'bottomright' }).addTo(this.map);

    // 무료 공개 OpenStreetMap 지도 타일 (API 키 없이 한국어 도로/지하철/단지명 선명하게 표시)
    window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors',
      maxZoom: 19,
    }).addTo(this.map);

    this.clusterer = window.L.markerClusterGroup({
      chunkedLoading: true,
      maxClusterRadius: 48,
      spiderfyOnMaxZoom: true,
      showCoverageOnHover: false,
      disableClusteringAtZoom: 16,
    });
    this.map.addLayer(this.clusterer);

    this.map.on('click', (e) => {
      this.onMapClick({ lat: e.latlng.lat, lng: e.latlng.lng });
    });

    this.map.on('moveend', () => {
      this.onBoundsChange(this.getBounds());
    });
  }

  getBounds() {
    if (!this.map) return null;
    if (this.mode === 'kakao') {
      const b = this.map.getBounds();
      const sw = b.getSouthWest();
      const ne = b.getNorthEast();
      const c = this.map.getCenter();
      return {
        minLat: sw.getLat(), maxLat: ne.getLat(),
        minLng: sw.getLng(), maxLng: ne.getLng(),
        centerLat: c.getLat(), centerLng: c.getLng(),
      };
    }
    const b = this.map.getBounds();
    const c = this.map.getCenter();
    return {
      minLat: b.getSouth(), maxLat: b.getNorth(),
      minLng: b.getWest(), maxLng: b.getEast(),
      centerLat: c.lat, centerLng: c.lng,
    };
  }

  setCenter(lat, lng, zoom) {
    const nLat = Number(lat);
    const nLng = Number(lng);
    if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return;
    this._lastCenter = { lat: nLat, lng: nLng };
    if (!this.map) return;
    if (this.mode === 'kakao') {
      const target = new window.kakao.maps.LatLng(nLat, nLng);
      // 레벨 변경을 먼저 적용한 뒤 중심을 고정해야 줌 전환 중 중심 이탈이 없음
      if (zoom) {
        const kakaoLevel = Math.max(1, Math.min(13, 18 - zoom));
        this.map.setLevel(kakaoLevel, { animate: false });
      }
      this.map.setCenter(target);
    } else {
      this.map.setView([nLat, nLng], zoom || this.map.getZoom(), { animate: false });
    }
  }

  invalidateSize() {
    if (!this.map) return;
    if (this.mode === 'kakao') {
      this.map.relayout();
    } else {
      this.map.invalidateSize();
    }
  }

  // 동일 좌표 마커들을 자동으로 그룹핑하여 렌더링 (중복 설치 단지 겹침 방지!)
  renderGroupedMarkers(items) {
    if (!this.map) return;

    // 1. 좌표별 그룹핑 (소수점 5자리 ≈ 1.1m 단위)
    const groups = new Map();
    for (const item of items) {
      if (item.lat === null || item.lat === undefined || item.lng === null || item.lng === undefined) continue;
      const key = `${Number(item.lat).toFixed(5)}_${Number(item.lng).toFixed(5)}`;
      if (!groups.has(key)) {
        groups.set(key, { lat: Number(item.lat), lng: Number(item.lng), items: [] });
      }
      groups.get(key).items.push(item);
    }

    if (this.mode === 'kakao') {
      this._renderKakaoMarkers(groups);
    } else {
      this._renderLeafletMarkers(groups);
    }
  }

  _buildPinSvgDataUri(color, text, textColor, count) {
    const badge = count > 1
      ? `<circle cx="33" cy="8" r="8" fill="#0f172a" stroke="#fff" stroke-width="1.5"/><text x="33" y="11.5" text-anchor="middle" fill="#fff" font-size="9" font-weight="800" font-family="sans-serif">${count > 9 ? '9+' : count}</text>`
      : '';
    const fontSize = text.length > 1 ? 10 : 12;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="42" height="44" viewBox="0 0 42 44">
      <path d="M20 42 C20 42 5 27.5 5 17 C5 8.7 11.7 2 20 2 C28.3 2 35 8.7 35 17 C35 27.5 20 42 20 42 Z" fill="${color}" stroke="#ffffff" stroke-width="2.2"/>
      <text x="20" y="21" text-anchor="middle" fill="${textColor}" font-size="${fontSize}" font-weight="900" font-family="sans-serif">${escapeHtml(text)}</text>
      ${badge}
    </svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
  }

  _renderKakaoMarkers(groups) {
    this.clusterer.clear();
    const markers = [];
    for (const group of groups.values()) {
      const lead = group.items[0];
      const count = group.items.length;
      const uri = this._buildPinSvgDataUri(
        lead.marker_color || '#1E3A8A',
        lead.marker_text || 'A',
        lead.marker_text_color || '#FFFFFF',
        count
      );
      const imageSize = new window.kakao.maps.Size(36, 38);
      const imageOption = { offset: new window.kakao.maps.Point(17, 36) };
      const markerImage = new window.kakao.maps.MarkerImage(uri, imageSize, imageOption);
      const marker = new window.kakao.maps.Marker({
        position: new window.kakao.maps.LatLng(group.lat, group.lng),
        image: markerImage,
        title: count > 1 ? `${lead.name} 외 ${count - 1}건` : lead.name,
      });
      window.kakao.maps.event.addListener(marker, 'click', () => {
        this.onMarkerGroupClick(group);
      });
      markers.push(marker);
    }
    this.clusterer.addMarkers(markers);
  }

  _renderLeafletMarkers(groups) {
    this.clusterer.clearLayers();
    const markers = [];
    for (const group of groups.values()) {
      const lead = group.items[0];
      const count = group.items.length;
      const isSched = group.items.some(i => i.install_status && i.install_status !== 'active');
      const bg = lead.marker_color || '#1E3A8A';
      const txt = escapeHtml(lead.marker_text || 'A');
      const txtCol = lead.marker_text_color || '#FFFFFF';
      const multiHtml = count > 1 ? `<span class="ooh-pin-multi-badge">${count > 9 ? '9+' : count}</span>` : '';

      const icon = window.L.divIcon({
        className: 'ooh-pin-wrapper',
        html: `<div class="ooh-pin ${isSched ? 'ooh-pin-scheduled' : ''}" style="background:${bg};color:${txtCol};"><span class="ooh-pin-label">${txt}</span>${multiHtml}</div>`,
        iconSize: [32, 32],
        iconAnchor: [16, 30],
      });

      const marker = window.L.marker([group.lat, group.lng], {
        icon,
        title: count > 1 ? `${lead.name} 외 ${count - 1}건` : `${lead.media_name} · ${lead.name}`,
      });
      marker.on('click', () => this.onMarkerGroupClick(group));
      markers.push(marker);
    }
    this.clusterer.addLayers(markers);
  }

  // 반경 검색 원 표시
  setRadiusCircle(lat, lng, radiusM) {
    this.clearRadiusCircle();
    if (!radiusM || !lat || !lng || !this.map) return;

    if (this.mode === 'kakao') {
      this.radiusCircle = new window.kakao.maps.Circle({
        center: new window.kakao.maps.LatLng(lat, lng),
        radius: radiusM,
        strokeWeight: 2,
        strokeColor: '#2563eb',
        strokeOpacity: 0.85,
        fillColor: '#3b82f6',
        fillOpacity: 0.12,
      });
      this.radiusCircle.setMap(this.map);
    } else {
      this.radiusCircle = window.L.circle([lat, lng], {
        radius: radiusM,
        color: '#2563eb',
        weight: 2,
        fillColor: '#3b82f6',
        fillOpacity: 0.12,
      }).addTo(this.map);
      this.centerMarker = window.L.circleMarker([lat, lng], {
        radius: 6,
        color: '#1d4ed8',
        fillColor: '#fff',
        fillOpacity: 1,
        weight: 3,
      }).addTo(this.map);
    }
  }

  // 검색한 주소/위치 좌표에 고정되는 검정색 핀 마커 (클러스터 미포함, 지도 이동 시 해당 주소에 고정)
  setSearchMarker(lat, lng, label = '') {
    this.clearSearchMarker();
    const nLat = Number(lat);
    const nLng = Number(lng);
    if (!Number.isFinite(nLat) || !Number.isFinite(nLng) || !this.map) return;

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">
      <path d="M18 42C18 42 4 27.6 4 17C4 9.27 10.27 3 18 3C25.73 3 32 9.27 32 17C32 27.6 18 42 18 42Z" fill="#111827" stroke="#FFFFFF" stroke-width="2.5" stroke-linejoin="round"/>
      <circle cx="18" cy="17" r="5.5" fill="#FFFFFF"/>
    </svg>`;

    if (this.mode === 'kakao') {
      const uri = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
      const markerImage = new window.kakao.maps.MarkerImage(
        uri,
        new window.kakao.maps.Size(34, 42),
        { offset: new window.kakao.maps.Point(17, 40) }
      );
      this.searchMarker = new window.kakao.maps.Marker({
        position: new window.kakao.maps.LatLng(nLat, nLng),
        image: markerImage,
        title: label || '검색 위치',
        zIndex: 1000,
        clickable: false,
      });
      this.searchMarker.setMap(this.map);
    } else {
      const icon = window.L.divIcon({
        className: 'search-anchor-pin-wrapper',
        html: `<div class="search-anchor-pin-svg">${svg.replace('width="36" height="44"', 'width="34" height="42"')}</div>`,
        iconSize: [34, 42],
        iconAnchor: [17, 40],
      });
      this.searchMarker = window.L.marker([nLat, nLng], {
        icon,
        title: label || '검색 위치',
        zIndexOffset: 2000,
        interactive: false,
      }).addTo(this.map);
    }
  }

  clearSearchMarker() {
    if (!this.searchMarker) return;
    if (this.mode === 'kakao') this.searchMarker.setMap(null);
    else if (this.map) this.map.removeLayer(this.searchMarker);
    this.searchMarker = null;
  }

  clearRadiusCircle() {
    if (this.radiusCircle) {
      if (this.mode === 'kakao') this.radiusCircle.setMap(null);
      else this.map.removeLayer(this.radiusCircle);
      this.radiusCircle = null;
    }
    if (this.centerMarker) {
      if (this.mode !== 'kakao') this.map.removeLayer(this.centerMarker);
      this.centerMarker = null;
    }
  }

  // 로드뷰 표시 (카카오 모드면 실시간 50:50 로드뷰, 기본 모드면 새창 카카오 로드뷰 딥링크 + 안내)
  openRoadviewAt(lat, lng, label = '') {
    const rvBox = document.getElementById(this.roadviewElId);
    if (!rvBox) return;

    if (this.mode === 'kakao' && this.roadviewClient) {
      rvBox.innerHTML = `<button class="roadview-close-btn" id="btn-close-rv-inner">로드뷰 닫기 ✕</button><div id="kakao-rv-canvas" style="width:100%;height:100%;"></div>`;
      const canvas = document.getElementById('kakao-rv-canvas');
      this.roadview = new window.kakao.maps.Roadview(canvas);
      const pos = new window.kakao.maps.LatLng(lat, lng);
      this.roadviewClient.getNearestPanoId(pos, 100, (panoId) => {
        if (panoId) {
          this.roadview.setPanoId(panoId, pos);
        } else {
          canvas.innerHTML = `<div class="roadview-placeholder"><h3>근처 로드뷰가 없습니다</h3><p>도로 주변 다른 위치를 클릭해 주세요.</p></div>`;
        }
      });
    } else {
      const kakaoLink = `https://map.kakao.com/link/roadview/${lat},${lng}`;
      rvBox.innerHTML = `
        <button class="roadview-close-btn" id="btn-close-rv-inner">로드뷰 닫기 ✕</button>
        <div class="roadview-placeholder">
          <div style="font-size:40px;">🛣️</div>
          <h3 style="margin:0;color:#fff;">카카오 로드뷰 분할 모드</h3>
          <p style="margin:0;font-size:13.5px;max-width:340px;line-height:1.6;">
            ${label ? `<strong>${escapeHtml(label)}</strong><br>` : ''}
            현재 기본 지도 모드입니다.<br>
            <a href="./admin.html#settings" style="color:#60a5fa;text-decoration:underline;">관리자 설정</a>에서 <strong>카카오 JavaScript API 키</strong>를 입력하면 이 화면에 실시간 로드뷰가 바로 표시됩니다.
          </p>
          <a href="${kakaoLink}" target="_blank" rel="noopener" class="btn btn-primary" style="margin-top:6px;">
            카카오맵 새 창에서 로드뷰 바로 보기 ↗
          </a>
        </div>
      `;
    }
  }

  // 카카오 장소/주소 검색 (카카오 모드일 때만 동작)
  searchPlace(keyword) {
    return new Promise((resolve) => {
      if (this.mode !== 'kakao' || !this.places) {
        resolve(null);
        return;
      }
      this.places.keywordSearch(keyword, (data, status) => {
        if (status === window.kakao.maps.services.Status.OK && data.length > 0) {
          resolve({ lat: Number(data[0].y), lng: Number(data[0].x), placeName: data[0].place_name });
        } else {
          this.geocoder.addressSearch(keyword, (res, st) => {
            if (st === window.kakao.maps.services.Status.OK && res.length > 0) {
              resolve({ lat: Number(res[0].y), lng: Number(res[0].x), placeName: res[0].address_name });
            } else {
              resolve(null);
            }
          });
        }
      });
    });
  }
}
