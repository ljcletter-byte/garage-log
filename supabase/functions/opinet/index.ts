// 차계부: 주변 주유소 오늘 가격 + 내 주유소 오늘 가격 (오피넷 유가정보 API 중계)
//  - { lat, lng, fuel, radius } → 주변 주유소 (aroundAll)
//  - { ids: [오피넷 주유소 번호...] } → 그 주유소들의 연료별 오늘 가격 (detailById)
// Supabase 대시보드 → Edge Functions → 새 함수 이름 "opinet" → 이 파일 내용을 붙여 넣고 Deploy.
// 오피넷 인증키는 Edge Functions → Secrets 에 OPINET_KEY 로 넣습니다(앱 파일에는 넣지 않음).
// 로그인 확인은 함수 안에서 합니다. 함수 설정의 "Verify JWT / Enforce JWT verification"은 꺼 주세요.
import proj4 from 'npm:proj4@2.11.0';

// 오피넷 좌표계(KATEC) ↔ GPS 좌표(WGS84)
const KATEC =
  '+proj=tmerc +lat_0=38 +lon_0=128 +k=0.9999 +x_0=400000 +y_0=600000 +ellps=bessel +units=m +no_defs +towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43';
const WGS84 = 'EPSG:4326';

// 연료 코드: 휘발유 B027, 경유 D047, 고급휘발유 B034, LPG K015
const PRODUCTS: Record<string, string> = { 휘발유: 'B027', 경유: 'D047', 고급휘발유: 'B034', LPG: 'K015', 하이브리드: 'B027' };
const BRANDS: Record<string, string> = {
  SKE: 'SK에너지', GSC: 'GS칼텍스', HDO: 'HD현대오일뱅크', SOL: 'S-OIL', RTE: '자가상표', RTX: '고속도로 알뜰', NHO: '농협 알뜰', ETC: '자가상표', E1G: 'E1', SKG: 'SK가스',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const key = Deno.env.get('OPINET_KEY');
  if (!key) return json({ error: 'OPINET_KEY 가 설정되지 않았습니다.' }, 500);

  // 로그인한 사람만: 요청에 담긴 로그인 토큰을 Supabase Auth에 직접 확인합니다
  // (새 방식의 API 키에서도 동작하도록, 대시보드의 JWT 검사 대신 여기서 확인)
  const auth = req.headers.get('authorization') ?? '';
  const apikey = req.headers.get('apikey') ?? '';
  if (!auth.startsWith('Bearer ') || !apikey) return json({ error: 'login required' }, 401);
  try {
    const who = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, {
      headers: { apikey, Authorization: auth },
      signal: AbortSignal.timeout(5000),
    });
    if (!who.ok) return json({ error: 'login required' }, 401);
  } catch {
    return json({ error: 'auth check failed' }, 503);
  }

  let body: { lat?: number; lng?: number; fuel?: string; radius?: number; ids?: string[] };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }

  // 내 주유소: 오피넷 주유소 번호로 오늘 가격 조회 (최대 12곳)
  if (Array.isArray(body.ids)) {
    const ids = [...new Set(body.ids.map(String).filter((s) => /^[A-Za-z0-9]{4,20}$/.test(s)))].slice(0, 12);
    const one = async (id: string) => {
      try {
        const r = await fetch(`https://www.opinet.co.kr/api/detailById.do?certkey=${encodeURIComponent(key)}&out=json&id=${id}`, {
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) return null;
        const o = (await r.json())?.RESULT?.OIL?.[0];
        if (!o) return null;
        const prices: Record<string, number> = {};
        for (const p of o.OIL_PRICE ?? []) if (Number(p.PRICE) > 0) prices[String(p.PRODCD)] = Number(p.PRICE);
        const [slng, slat] = proj4(KATEC, WGS84, [Number(o.GIS_X_COOR), Number(o.GIS_Y_COOR)]);
        const t = (o.OIL_PRICE ?? [])[0];
        return {
          id, name: String(o.OS_NM), brand: BRANDS[o.POLL_DIV_CO] ?? String(o.POLL_DIV_CO ?? ''),
          addr: String(o.NEW_ADR || o.VAN_ADR || ''), lat: Number(slat.toFixed(6)), lng: Number(slng.toFixed(6)),
          prices, // { B027: 휘발유, D047: 경유, B034: 고급휘발유, K015: LPG }
          at: t ? `${t.TRADE_DT ?? ''} ${t.TRADE_TM ?? ''}`.trim() : '',
        };
      } catch {
        return null;
      }
    };
    const out = (await Promise.all(ids.map(one))).filter(Boolean);
    return json({ stations: out });
  }
  const lat = Number(body.lat), lng = Number(body.lng);
  // 대한민국 범위 밖 좌표는 거절
  if (!(lat > 32 && lat < 39.5 && lng > 124 && lng < 132)) return json({ error: 'bad location' }, 400);
  const prodcd = PRODUCTS[String(body.fuel)] ?? 'B027';
  const radius = Math.min(5000, Math.max(500, Number(body.radius) || 3000));

  const [x, y] = proj4(WGS84, KATEC, [lng, lat]);
  const url = `https://www.opinet.co.kr/api/aroundAll.do?certkey=${encodeURIComponent(key)}&out=json&x=${x.toFixed(1)}&y=${y.toFixed(1)}&radius=${radius}&prodcd=${prodcd}&sort=2`;
  let data: any;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return json({ error: `opinet ${r.status}` }, 502);
    data = await r.json();
  } catch (e) {
    return json({ error: 'opinet 응답 없음' }, 504);
  }
  const oil = data?.RESULT?.OIL;
  if (!Array.isArray(oil)) return json({ error: 'opinet 형식 오류', detail: JSON.stringify(data).slice(0, 200) }, 502);

  const stations = oil.map((o: any) => {
    const [slng, slat] = proj4(KATEC, WGS84, [Number(o.GIS_X_COOR), Number(o.GIS_Y_COOR)]);
    return {
      id: String(o.UNI_ID),
      name: String(o.OS_NM),
      brand: BRANDS[o.POLL_DIV_CD ?? o.POLL_DIV_CO] ?? String(o.POLL_DIV_CD ?? o.POLL_DIV_CO ?? ''),
      price: Number(o.PRICE),
      km: Number(o.DISTANCE) / 1000,
      lat: Number(slat.toFixed(6)),
      lng: Number(slng.toFixed(6)),
    };
  });
  return json({ fuel: prodcd, stations });
});
