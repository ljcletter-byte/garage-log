/* 차계부 PWA
   - 기록은 먼저 이 기기의 IndexedDB에 저장됩니다(오프라인 우선).
   - 가족 공유를 켜면 Supabase를 통해 다른 휴대폰과 자동으로 동기화합니다. */
'use strict';

/* ───────────── 유틸 ───────────── */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () =>
  globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const num = (v) => {
  if (v == null) return null;
  const s = String(v).replace(/[,\s]/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

// 날짜는 기기의 현지 시각(한국이면 KST) 기준 'YYYY-MM-DD' 문자열로 다룹니다.
// toISOString()은 UTC라서 한국에서는 하루가 당겨지므로 날짜 계산에 쓰지 않습니다.
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const parseD = (s) => {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (s, n) => {
  const d = parseD(s);
  d.setDate(d.getDate() + n);
  return ymd(d);
};
const addMonths = (s, n) => {
  const d = parseD(s);
  const day = d.getDate();
  const r = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate();
  r.setDate(Math.min(day, last)); // 1/31 + 1개월 = 2/28(29)
  return ymd(r);
};
const daysBetween = (a, b) => Math.round((parseD(b) - parseD(a)) / 864e5);
const fmtD = (s) => (s ? s.slice(0, 10).replaceAll('-', '.') : '—');
const fmtKm = (n) => Math.round(n).toLocaleString('ko-KR');
const fmtWon = (n) => Math.round(n).toLocaleString('ko-KR') + '원';
const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString('ko-KR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtTime = (iso) => {
  const d = new Date(iso);
  return `${fmtD(ymd(d))} ${d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`;
};
const byDateKm = (a, b) => a.date.localeCompare(b.date) || (a.odometer ?? 0) - (b.odometer ?? 0);

/* ───────────── 저장소 (IndexedDB) ───────────── */
// 'state' = 기록, 'sync' = 동기화 상태, 'session' = 로그인 토큰(백업 파일에는 들어가지 않음)
const DB_NAME = 'garage-log';
const STORE = 'kv';
let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => {
        const db = req.result;
        // iOS 등에서 연결이 끊기면 다음 사용 때 새로 엽니다.
        db.onclose = () => (dbPromise = null);
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
  }
  return dbPromise;
}
// 연결이 끊긴 상태에서 실패하면 한 번 새로 열어 다시 시도합니다.
async function withDb(fn) {
  try {
    return await fn(await openDb());
  } catch (err) {
    if (err && err.name === 'QuotaExceededError') throw err;
    dbPromise = null;
    return fn(await openDb());
  }
}
function dbGet(key) {
  return withDb((db) => new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}
// 같은 앱을 탭 두 개로 열어 두었을 때 서로의 저장을 덮어쓰지 않도록, 저장할 때마다 다른 탭에 알립니다.
const tabChannel = 'BroadcastChannel' in globalThis ? new BroadcastChannel('garage-log') : null;
function dbPut(values) {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    for (const [k, v] of Object.entries(values)) tx.objectStore(STORE).put(v, k);
    tx.oncomplete = () => {
      if (tabChannel) tabChannel.postMessage({ keys: Object.keys(values) });
      resolve();
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

// 기록 종류 ↔ state 안의 목록 이름
const KINDS = [
  ['vehicle', 'vehicles'],
  ['reading', 'readings'],
  ['item', 'items'],
  ['record', 'records'],
  ['fuel', 'fuel'],
  ['trip', 'trips'],
  ['station', 'stations'], // 내 주유소(자주 가는 주유소) — 차와 상관없이 가족이 함께 씀
];
const LIST_OF = Object.fromEntries(KINDS);

const emptyState = () => ({
  version: 2,
  vehicles: [],
  readings: [],
  items: [],
  records: [],
  fuel: [],
  trips: [],
  stations: [],
  // prefs는 이 기기에만 해당하고 동기화하지 않습니다.
  prefs: { lastBackup: null, currentCarId: null, myName: '', fuelMode: null, navApp: null },
});
// ver = 기록별로 마지막으로 확인한 서버 버전(updated_at). 다른 휴대폰이 그사이 고쳤는지 알아내는 데 씁니다.
const emptySync = () => ({ householdId: null, householdName: '', inviteCode: '', lastPull: null, lastSync: null, pending: {}, seq: 0, ver: {} });
let state = emptyState();
let sync = emptySync();
let session = null;

/* ───────────── 기록 정규화 (백업·동기화 공용) ───────────── */
const nn = (x) => (x == null || x === '' ? null : Number.isFinite(Number(x)) ? Number(x) : null);
const ss = (x) => (x == null || x === '' ? null : String(x));
const dd = (x) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}/.test(x) ? x.slice(0, 10) : today());
const NORM = {
  vehicle: (v) => ({
    id: ss(v.id) || uid(),
    nickname: ss(v.nickname) || '내 차',
    make: ss(v.make) || '',
    model: ss(v.model) || '',
    odometer: Math.round(nn(v.odometer) ?? 0),
    fuelType: ss(v.fuelType) || '휘발유',
    photo: typeof v.photo === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v.photo) ? v.photo : null,
    remindDays: nn(v.remindDays) ?? 30,
    remindKm: nn(v.remindKm) ?? 500,
    createdAt: ss(v.createdAt) || new Date().toISOString(),
  }),
  reading: (r, cid) =>
    nn(r.odometer) == null ? null : { id: ss(r.id) || uid(), carId: ss(r.carId) || cid, date: dd(r.date), odometer: Math.round(nn(r.odometer)), note: ss(r.note), by: ss(r.by) },
  item: (i, cid) =>
    !i.name
      ? null
      : {
          id: ss(i.id) || uid(), carId: ss(i.carId) || cid, name: String(i.name), intervalKm: nn(i.intervalKm), intervalMonths: nn(i.intervalMonths),
          lastKm: nn(i.lastKm), lastDate: i.lastDate ? dd(i.lastDate) : null, note: ss(i.note),
          dueDate: i.dueDate ? dd(i.dueDate) : null, // 만기일형(보험·자동차세·정기검사): 다음 만기일
        },
  record: (r, cid) =>
    !r.name
      ? null
      : {
          id: ss(r.id) || uid(), carId: ss(r.carId) || cid, itemId: ss(r.itemId), name: String(r.name), date: dd(r.date), odometer: nn(r.odometer),
          cost: nn(r.cost), note: ss(r.note), by: ss(r.by),
          // 이 기록이 주기를 새로 시작하기 전의 마지막 정비(기록을 지우면 여기로 되돌림)
          prevLastDate: r.prevLastDate ? dd(r.prevLastDate) : null, prevLastKm: nn(r.prevLastKm),
          // 만기일형 항목: 이 기록이 바꾼 만기일과 그 전 만기일(기록을 지우면 되돌림)
          prevDueDate: r.prevDueDate ? dd(r.prevDueDate) : null, dueSet: r.dueSet ? dd(r.dueSet) : null,
        },
  fuel: (f, cid) =>
    !(nn(f.liters) > 0) || nn(f.odometer) == null
      ? null
      : {
          id: ss(f.id) || uid(), carId: ss(f.carId) || cid, date: dd(f.date), odometer: Math.round(nn(f.odometer)), liters: nn(f.liters),
          pricePerLiter: nn(f.pricePerLiter), amount: nn(f.amount), fullTank: f.fullTank === true || !!Number(f.fullTank), station: ss(f.station), localPay: !!f.localPay,
          note: ss(f.note), by: ss(f.by),
        },
  trip: (t, cid) =>
    !Array.isArray(t.points) || !t.startedAt
      ? null
      : {
          id: ss(t.id) || uid(), carId: ss(t.carId) || cid, startedAt: String(t.startedAt), endedAt: String(t.endedAt || t.startedAt),
          distanceKm: nn(t.distanceKm) ?? 0, points: t.points.filter((p) => p && typeof p === 'object' && Number.isFinite(p.lat) && Number.isFinite(p.lng)), by: ss(t.by),
        },
  station: (s) =>
    !s.name || !Number.isFinite(nn(s.lat)) || !Number.isFinite(nn(s.lng))
      ? null
      : {
          id: ss(s.id) || uid(), name: String(s.name).slice(0, 60), lat: nn(s.lat), lng: nn(s.lng),
          opId: ss(s.opId), // 오피넷 주유소 번호(오늘 가격 조회용). 모르면 위치로 찾아서 채움
          addr: ss(s.addr), brand: ss(s.brand), order: nn(s.order) ?? 0, by: ss(s.by),
        },
};

// 저장된 데이터나 백업을 현재(차 여러 대) 형식으로 바꿉니다.
// 1대용(이전 버전·예전 차계부 앱) 형식이면 그 차에 기록을 모두 붙입니다.
function toV2(d) {
  const out = emptyState();
  const arr = (x) => (Array.isArray(x) ? x : []);
  if (Array.isArray(d.vehicles)) {
    out.vehicles = d.vehicles.filter((v) => v && typeof v === 'object').map(NORM.vehicle);
  } else if (d.vehicle && typeof d.vehicle === 'object') {
    out.vehicles = [NORM.vehicle({ ...d.vehicle, id: d.vehicle.id || uid() })];
  }
  const fallback = out.vehicles[0]?.id ?? null;
  for (const [kind, list] of KINDS.slice(1)) out[list] = arr(d[list]).map((x) => x && NORM[kind](x, fallback)).filter(Boolean);
  if (d.prefs && typeof d.prefs === 'object') {
    out.prefs.lastBackup = ss(d.prefs.lastBackup);
    out.prefs.currentCarId = ss(d.prefs.currentCarId);
    out.prefs.myName = ss(d.prefs.myName) || '';
    out.prefs.fuelMode = ['amount', 'liters'].includes(d.prefs.fuelMode) ? d.prefs.fuelMode : null;
    out.prefs.navApp = ['kakao', 'naver', 'tmap'].includes(d.prefs.navApp) ? d.prefs.navApp : null;
  }
  return out;
}
function isBackupShape(d) {
  return d && typeof d === 'object' && ('vehicle' in d || Array.isArray(d.vehicles) || Array.isArray(d.items) || Array.isArray(d.readings));
}

/* ───────────── 현재 차 ───────────── */
const carId = () => state.prefs.currentCarId;
const carById = (id) => state.vehicles.find((v) => v.id === id) || null;
const car = () => carById(carId());
const ofCar = (list, cid = carId()) => state[list].filter((x) => x.carId === cid);
const sortedCars = () => [...state.vehicles].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
function ensureCar() {
  if (!car()) state.prefs.currentCarId = sortedCars()[0]?.id ?? null;
}
const me = () => state.prefs.myName || null;
// “이름”을/를 — 마지막 글자 받침에 맞춰 붙입니다(한글이 아니면 '을(를)').
const eulReul = (w) => {
  const c = String(w ?? '').trim().slice(-1).charCodeAt(0);
  if (!(c >= 0xac00 && c <= 0xd7a3)) return '을(를)';
  return (c - 0xac00) % 28 ? '을' : '를';
};
const byTag = (x) => (x.by ? ` · ${esc(x.by)}` : '');

/* ───────────── 저장 ───────────── */
async function commit(message) {
  ensureCar();
  if (sync.householdId) trackChanges();
  try {
    await dbPut({ state, sync });
  } catch (err) {
    console.error(err);
    const full = err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message)));
    // 화면과 저장된 내용이 어긋나지 않도록, 마지막으로 저장된 상태로 되돌립니다.
    try {
      const saved = await dbGet('state');
      if (saved) state = toV2(saved);
      const s = await dbGet('sync');
      if (s) sync = { ...emptySync(), ...s };
      snapshot = flatten(state);
    } catch (_) {}
    render();
    toast(full ? '휴대폰 저장 공간이 부족해 저장하지 못했습니다. 공간을 비우거나 설정에서 백업을 내보내 주세요.' : '저장하지 못했습니다. 다시 시도해 주세요.');
    return false;
  }
  render();
  if (message) toast(message);
  scheduleSync();
  return true;
}

/* ───────────── 계산 (차별) ───────────── */
function observations(cid = carId()) {
  const o = [];
  for (const r of ofCar('readings', cid)) o.push({ date: r.date, odometer: r.odometer });
  for (const f of ofCar('fuel', cid)) if (f.odometer != null) o.push({ date: f.date, odometer: f.odometer });
  for (const r of ofCar('records', cid)) if (r.odometer != null) o.push({ date: r.date, odometer: r.odometer });
  return o.sort(byDateKm);
}
function currentKm(cid = carId()) {
  const o = observations(cid);
  return Math.max(carById(cid)?.odometer ?? 0, ...o.map((x) => x.odometer), 0);
}
// 하루 평균 주행: 최근 90일(7일 이상 간격일 때), 아니면 전체 기간
function pace(cid = carId()) {
  const o = observations(cid);
  if (o.length < 2) return null;
  const last = o[o.length - 1];
  let w = o.filter((x) => x.date >= addDays(last.date, -90));
  if (w.length < 2 || daysBetween(w[0].date, last.date) < 7) w = o;
  const d = daysBetween(w[0].date, last.date);
  const km = last.odometer - w[0].odometer;
  return d > 0 && km > 0 ? km / d : null;
}
function kmInMonth(key, o = observations()) {
  const inM = o.filter((x) => x.date.startsWith(key));
  if (!inM.length) return 0;
  const before = o.filter((x) => x.date < key + '-01');
  const start = before.length ? before[before.length - 1].odometer : inM[0].odometer;
  return Math.max(0, inM[inM.length - 1].odometer - start);
}
function monthlyKm(n = 6) {
  const o = observations();
  const t = parseD(today());
  const res = [];
  for (let i = n - 1; i >= 0; i--) {
    const m = new Date(t.getFullYear(), t.getMonth() - i, 1);
    const key = `${m.getFullYear()}-${pad(m.getMonth() + 1)}`;
    res.push({ key, label: `${m.getMonth() + 1}월`, km: kmInMonth(key, o) });
  }
  return res;
}
// 막지는 않지만 잘못 넣었을 가능성이 큰 숫자: 한 번 더 저장을 누르면 그대로 저장합니다.
let odoOkKey = '';
function odoConfirm(date, km, exceptId = null) {
  const all = [...ofCar('readings'), ...ofCar('fuel'), ...ofCar('records').filter((r) => r.odometer != null)].filter((x) => x.id !== exceptId);
  let warn = '';
  const sameDay = all.filter((x) => x.date === date);
  const far = sameDay.find((x) => Math.abs(x.odometer - km) > 1000);
  if (far) warn = `같은 날 기록(${fmtKm(far.odometer)} km)과 ${fmtKm(Math.abs(far.odometer - km))} km나 차이 납니다.`;
  if (!warn) {
    let before = null;
    for (const x of all) if (x.date < date && (!before || x.odometer > before.odometer)) before = x;
    if (before) {
      const jump = km - before.odometer;
      const days = Math.max(1, daysBetween(before.date, date));
      if (jump > 2000 && jump / days > 800) warn = `${fmtD(before.date)} 기록(${fmtKm(before.odometer)} km)보다 ${fmtKm(jump)} km 늘었습니다.`;
    } else if (car() && car().odometer && km < car().odometer - 5000 && !all.length)
      warn = `차를 등록할 때 넣은 ${fmtKm(car().odometer)} km보다 훨씬 작습니다.`;
  }
  if (!warn) return '';
  const key = `${date}|${km}`;
  if (odoOkKey === key) return '';
  odoOkKey = key;
  return `${warn} 숫자를 확인해 주세요. 맞으면 저장을 한 번 더 누르세요.`;
}
function checkOdometer(date, km, exceptId = null) {
  let before = null;
  let after = null;
  const all = [...ofCar('readings'), ...ofCar('fuel'), ...ofCar('records').filter((r) => r.odometer != null)].filter((x) => x.id !== exceptId);
  for (const x of all) {
    // 같은 날 기록끼리는 순서를 알 수 없으므로 비교하지 않습니다.
    if (x.date < date && (!before || x.odometer > before.odometer)) before = x;
    if (x.date > date && (!after || x.odometer < after.odometer)) after = x;
  }
  if (before && km < before.odometer)
    return `${fmtD(before.date)} 기록(${fmtKm(before.odometer)} km)보다 작습니다. 숫자나 날짜, 선택한 차를 확인해 주세요.`;
  if (after && km > after.odometer)
    return `${fmtD(after.date)} 기록(${fmtKm(after.odometer)} km)보다 큽니다. 숫자나 날짜, 선택한 차를 확인해 주세요.`;
  return odoConfirm(date, km, exceptId);
}

// 금액으로 넣은 주유는 결제 금액 그대로, 리터로 넣은 주유는 리터 × 단가
const fuelCost = (f) => (f.amount ? f.amount : f.pricePerLiter ? f.liters * f.pricePerLiter : 0);
// 연비 = (이번 가득 주유 주행거리 − 직전 가득 주유 주행거리) ÷ 그 사이 넣은 기름 전체(부분 주유 포함)
function fuelStats() {
  const f = ofCar('fuel').sort(byDateKm);
  const eco = new Map();
  let lastFull = null;
  let litersSince = 0;
  let distSum = 0;
  let litersSum = 0;
  for (const x of f) {
    if (lastFull) {
      litersSince += x.liters;
      if (x.fullTank) {
        const dist = x.odometer - lastFull.odometer;
        if (dist > 0 && litersSince > 0) {
          eco.set(x.id, dist / litersSince);
          distSum += dist;
          litersSum += litersSince;
        }
      }
    }
    if (x.fullTank) {
      lastFull = x;
      litersSince = 0;
    }
  }
  const month = today().slice(0, 7);
  const lastPriced = [...f].reverse().find((x) => x.pricePerLiter);
  return {
    eco,
    avg: litersSum > 0 ? distSum / litersSum : null,
    totalLiters: f.reduce((s, x) => s + x.liters, 0),
    totalCost: f.reduce((s, x) => s + fuelCost(x), 0),
    monthCost: f.filter((x) => x.date.startsWith(month)).reduce((s, x) => s + fuelCost(x), 0),
    lastPrice: lastPriced ? lastPriced.pricePerLiter : null,
  };
}

function itemStatus(it, cur, p, v) {
  const remindDays = v?.remindDays ?? 30;
  const remindKm = v?.remindKm ?? 500;
  const t = today();
  let kmLeft = null, dueKm = null, daysLeft = null, dueDate = null, projDate = null, used = 0;
  if (it.dueDate) {
    // 만기일형: 정해진 날짜까지 남은 날
    dueDate = it.dueDate;
    daysLeft = daysBetween(t, dueDate);
    const span = it.intervalMonths ? daysBetween(addMonths(dueDate, -it.intervalMonths), dueDate) : 365;
    used = Math.max(0, Math.min(1.2, 1 - daysLeft / span));
    const overdue = daysLeft < 0;
    const soon = !overdue && daysLeft <= remindDays;
    return { state: overdue ? 'overdue' : soon ? 'soon' : 'ok', kmLeft, dueKm, daysLeft, dueDate, projDate, next: dueDate, used };
  }
  if (it.intervalKm && it.lastKm != null) {
    dueKm = it.lastKm + it.intervalKm;
    kmLeft = dueKm - cur;
    used = Math.max(used, (cur - it.lastKm) / it.intervalKm);
    if (p && kmLeft > 0) projDate = addDays(t, Math.round(kmLeft / p));
  }
  if (it.intervalMonths && it.lastDate) {
    dueDate = addMonths(it.lastDate, it.intervalMonths);
    daysLeft = daysBetween(t, dueDate);
    const span = daysBetween(it.lastDate, dueDate);
    if (span > 0) used = Math.max(used, daysBetween(it.lastDate, t) / span);
  }
  if (kmLeft == null && daysLeft == null) return { state: 'none', used: 0 };
  const overdue = (kmLeft != null && kmLeft <= 0) || (daysLeft != null && daysLeft < 0);
  const soon =
    !overdue &&
    ((kmLeft != null && kmLeft <= remindKm) ||
      (daysLeft != null && daysLeft <= remindDays) ||
      (projDate != null && daysBetween(t, projDate) <= remindDays)); // 현재 주행 페이스로 곧 도래
  const next = [dueDate, projDate].filter(Boolean).sort()[0] || null;
  return { state: overdue ? 'overdue' : soon ? 'soon' : 'ok', kmLeft, dueKm, daysLeft, dueDate, projDate, next, used };
}
function nextDue(it, doneDate) {
  if (!it.intervalMonths) return it.dueDate;
  if (!it.dueDate) return addMonths(doneDate, it.intervalMonths);
  // 지난 주기에 한 일을 나중에 적은 경우: 만기일을 바꾸지 않음
  if (doneDate <= addDays(addMonths(it.dueDate, -it.intervalMonths), 31)) return it.dueDate;
  // 미리 했거나 제때 했으면 원래 만기일부터, 한참 늦게 했으면 한 날부터 다음 주기
  const base = doneDate > addDays(it.dueDate, 31) ? doneDate : it.dueDate;
  return addMonths(base, it.intervalMonths);
}
// 만기일형 항목에 완료 기록을 반영. 만기일이 앞으로 갈 때만 바꾸고, 되돌릴 수 있게 기록에 적어 둡니다.
function applyDue(item, r) {
  r.prevDueDate = null;
  r.dueSet = null;
  const next = nextDue(item, r.date);
  if (!next || (item.dueDate && next <= item.dueDate)) return null;
  r.prevDueDate = item.dueDate;
  r.dueSet = next;
  item.dueDate = next;
  return next;
}
const STATE_ORDER = { overdue: 0, soon: 1, ok: 2, none: 3 };
function sortedItems(cid = carId()) {
  const cur = currentKm(cid);
  const p = pace(cid);
  const v = carById(cid);
  return ofCar('items', cid)
    .map((it) => ({ it, s: itemStatus(it, cur, p, v) }))
    .sort((a, b) => STATE_ORDER[a.s.state] - STATE_ORDER[b.s.state] || b.s.used - a.s.used);
}
function carAlert(cid) {
  const s = sortedItems(cid);
  if (s.some((x) => x.s.state === 'overdue')) return 'overdue';
  if (s.some((x) => x.s.state === 'soon')) return 'soon';
  return '';
}
const STATE_LABEL = { overdue: '기한 지남', soon: '곧 할 때', ok: '정상', none: '날짜 미입력' };

/* ───────────── 화면 공통 ───────────── */
const TABS = ['home', 'maintenance', 'mileage', 'fuel', 'trips'];
let tab = 'home';

/* ───────────── 배경색 (이 휴대폰에만 저장) ───────────── */
// [이름, 밝은 배경, 밝은 강조, 어두운 배경, 어두운 강조]. 나머지 색은 style.css의 [data-bg]
const BGS = {
  rose: ['로즈', '#faf8f8', '#a8445f', '#1b1718', '#e0849c'],
  sky: ['하늘', '#eaf2fa', '#1f659c', '#111a22', '#7fbdec'],
  forest: ['숲', '#ebf4ec', '#2c6e45', '#121b15', '#83cc9c'],
  sand: ['모래', '#f7f0e2', '#865812', '#1d1910', '#e0b264'],
  lavender: ['라벤더', '#f1eef9', '#6a4ba8', '#18151f', '#b9a0ec'],
  gray: ['회색', '#f0f1f2', '#47535f', '#131415', '#b3c0cc'],
};
function currentBg() {
  const k = document.documentElement.dataset.bg;
  return Object.hasOwn(BGS, k || '') ? k : 'rose';
}
function setBg(k, save = true) {
  if (!Object.hasOwn(BGS, k)) k = 'rose';
  document.documentElement.dataset.bg = k;
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  if (metas[0]) metas[0].content = BGS[k][1];
  if (metas[1]) metas[1].content = BGS[k][3];
  if (!save) return;
  try {
    localStorage.setItem('garage-bg', k);
  } catch (_) {
    toast('이 브라우저에서는 배경색이 저장되지 않아, 앱을 다시 열면 원래 색으로 돌아갑니다.');
  }
}
setBg(currentBg(), false);

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 2600);
}

function setTab(next) {
  if (!TABS.includes(next)) next = 'home';
  tab = next;
  const url = new URL(location.href);
  url.searchParams.set('tab', next);
  url.searchParams.delete('add');
  history.replaceState(null, '', url);
  render();
  window.scrollTo(0, 0);
}

function renderHeader() {
  const v = car();
  $('#carTitle').textContent = v ? v.nickname : '차계부';
  $('#carSub').textContent = v
    ? [v.make, v.model].filter(Boolean).join(' ') + (v.make || v.model ? ' · ' : '') + `${fmtKm(currentKm())} km`
    : '내 차 정비 기록';
  const mark = $('.brand-mark');
  if (v && v.photo) {
    mark.style.backgroundImage = `url("${v.photo}")`;
    mark.classList.add('photo');
  } else {
    mark.style.backgroundImage = '';
    mark.classList.remove('photo');
  }
  document.title = v ? `${v.nickname} · 차계부` : '차계부';
  renderSyncDot();
}

function carBar() {
  const cars = sortedCars();
  if (!cars.length) return '';
  return `<div class="carbar" role="group" aria-label="차 선택">${cars
    .map((v) => {
      const a = carAlert(v.id);
      return `<button class="chip ${v.id === carId() ? 'on' : ''}" aria-pressed="${v.id === carId()}" data-action="pick-car" data-id="${esc(v.id)}">${esc(
        v.nickname
      )}${a ? `<span class="dot ${a}" title="${STATE_LABEL[a]}"></span>` : ''}</button>`;
    })
    .join('')}<button class="chip add" data-action="add-car" aria-label="차 추가">＋ 차 추가</button></div>`;
}

function render() {
  ensureCar();
  renderHeader();
  const main = $('#main');
  const tabbar = $('#tabbar');
  if (!car()) {
    tabbar.classList.add('hidden');
    main.innerHTML = viewWelcome();
    return;
  }
  tabbar.classList.remove('hidden');
  for (const b of tabbar.querySelectorAll('button')) {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  const views = { home: viewHome, maintenance: viewMaintenance, mileage: viewMileage, fuel: viewFuel, trips: viewTrips };
  main.innerHTML = carBar() + views[tab]();
  if (tab === 'home' || tab === 'fuel') loadFavPrices();
}

const ICON = {
  gauge: '<svg viewBox="0 0 24 24"><path d="M4 17a8 8 0 1 1 16 0"/><path d="m12 17 4-5"/></svg>',
  wrench: '<svg viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.1L4 16.7 7.3 20l5.3-5.3a4 4 0 0 0 5.1-5.4l-2.4 2.4-2.6-.7-.7-2.6z"/></svg>',
  fuel: '<svg viewBox="0 0 24 24"><path d="M5 20V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v15M4 20h11M5 10h9M14 8l3 2v7a1.5 1.5 0 0 0 3 0V9l-3-3"/></svg>',
  route: '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"/><path d="M8 17h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7"/></svg>',
};

const stat = (label, value, unit = '', hint = '') =>
  `<div class="stat"><div class="label">${label}</div><div class="value num">${value}${unit ? `<small>${unit}</small>` : ''}</div>${
    hint ? `<div class="hint">${hint}</div>` : ''
  }</div>`;
const empty = (title, body, btn = '') => `<div class="empty"><strong>${title}</strong>${body}${btn ? `<div style="margin-top:12px">${btn}</div>` : ''}</div>`;
const delBtn = (action, id, label) => `<button class="del-btn" data-action="${action}" data-id="${esc(id)}" aria-label="${esc(label)}" title="${esc(label)}">✕</button>`;

function itemDetail(s) {
  const parts = [];
  if (s.kmLeft != null) parts.push(s.kmLeft > 0 ? `${fmtKm(s.kmLeft)} km 남음` : `${fmtKm(-s.kmLeft)} km 초과`);
  if (s.daysLeft != null) parts.push(s.daysLeft >= 0 ? `${s.daysLeft}일 남음` : `${-s.daysLeft}일 지남`);
  return parts.join(' · ');
}
function itemSub(it, s) {
  if (s.state === 'none') return '마지막 정비를 입력하면 알림이 시작됩니다.';
  if (it.dueDate) return `만기 ${fmtD(it.dueDate)}${it.intervalMonths ? ` · ${it.intervalMonths}개월마다` : ''}`;
  const parts = [];
  if (s.dueKm != null) parts.push(`${fmtKm(s.dueKm)} km`);
  if (s.dueDate) parts.push(fmtD(s.dueDate));
  let t = `다음 ${parts.join(' 또는 ')}`;
  if (s.projDate && (!s.dueDate || s.projDate < s.dueDate)) t += ` · 현재 페이스면 약 ${fmtD(s.projDate)}`;
  return t;
}
function intervalText(it) {
  const p = [];
  if (it.dueDate) return `만기일 ${fmtD(it.dueDate)}`;
  if (it.intervalKm) p.push(`${fmtKm(it.intervalKm)} km마다`);
  if (it.intervalMonths) p.push(`${it.intervalMonths}개월마다`);
  return p.join(' · ');
}
function itemRow(it, s, withAction = true) {
  const pct = Math.min(100, Math.round(s.used * 100));
  return `<li>
    <div class="grow click-row" role="button" tabindex="0" data-action="edit-item" data-id="${esc(it.id)}">
      <div class="title">${esc(it.name)} <span class="badge ${s.state}">${STATE_LABEL[s.state]}</span></div>
      <div class="meta">${s.state === 'none' ? esc(intervalText(it)) : `<b class="num">${itemDetail(s)}</b> · ${itemSub(it, s)}`}</div>
      ${s.state !== 'none' ? `<div class="bar ${s.state}"><i style="width:${pct}%"></i></div>` : ''}
    </div>
    ${withAction ? `<button class="btn small" data-action="add-record" data-id="${esc(it.id)}">완료</button>` : ''}
  </li>`;
}

/* ───────────── 화면: 처음 ───────────── */
function viewWelcome() {
  return `<section class="panel hero">
    <img src="icons/icon-192.png" width="72" height="72" alt="" style="border-radius:18px">
    <h1>내 차의 정비 기록을<br>한 곳에 모아 두세요</h1>
    <p>정비 주기 알림, 주행거리, 주유와 연비, 주행 경로까지.<br>차 여러 대, 가족과 함께 기록할 수 있습니다.</p>
    <div class="chips">
      <span class="badge accent">오프라인 사용</span>
      <span class="badge accent">차 여러 대</span>
      <span class="badge accent">가족 공유</span>
    </div>
    <div class="stack" style="max-width:280px;margin:0 auto;gap:8px">
      <button class="btn primary" data-action="add-car">차 등록하기</button>
      <button class="btn" data-action="share">가족 공유에 참여하기</button>
      <button class="btn ghost" data-action="import-file">백업 파일 가져오기</button>
    </div>
  </section>`;
}

/* ───────────── 화면: 홈 ───────────── */
function viewHome() {
  const cur = currentKm();
  const p = pace();
  const fs = fuelStats();
  const obs = observations();
  const month = today().slice(0, 7);
  const notices = [];

  if (rec.active)
    notices.push(`<div class="notice info"><span class="rec"><span class="pulse"></span></span><div class="grow">${esc(carById(rec.carId)?.nickname ?? '')} 주행을 기록하고 있습니다.</div><button class="btn small" data-tab-go="trips">보기</button></div>`);
  const entries = state.readings.length + state.records.length + state.fuel.length + state.trips.length;
  const lb = state.prefs.lastBackup;
  if (!sync.householdId && entries >= 3 && (!lb || daysBetween(lb, today()) >= 30))
    notices.push(`<div class="notice warn"><div class="grow"><b>백업할 때가 됐습니다.</b><br><span class="small">기록이 이 기기에만 있습니다. 가족 공유를 켜면 클라우드에도 보관됩니다. ${
      lb ? `마지막 백업 ${fmtD(lb)}.` : ''
    }</span></div><div class="btn-row" style="flex-direction:column"><button class="btn small" data-action="export">백업</button><button class="btn small" data-action="share">공유 켜기</button></div></div>`);
  if (sync.householdId && session && syncStatus === 'error')
    notices.push(`<div class="notice warn"><div class="grow"><b>동기화하지 못했습니다</b><br><span class="small">${esc(syncError)} 기록은 이 기기에 안전하게 저장되어 있고, 다음에 다시 시도합니다.</span></div><button class="btn small" data-action="share">자세히</button></div>`);
  if (sync.householdId && !session)
    notices.push(`<div class="notice warn"><div class="grow"><b>다시 로그인해 주세요</b><br><span class="small">로그인이 만료되어 동기화가 멈췄습니다. 기록은 이 기기에 저장되고 있습니다.</span></div><button class="btn small" data-action="share">로그인</button></div>`);
  const lastObs = obs[obs.length - 1];
  if (lastObs && daysBetween(lastObs.date, today()) >= 21)
    notices.push(`<div class="notice warn"><div class="grow"><b>주행거리 기록이 오래되었습니다</b><br><span class="small">${daysBetween(
      lastObs.date,
      today()
    )}일째 새 기록이 없습니다. 예측을 위해 하나 추가해 주세요.</span></div><button class="btn small" data-action="add-reading">기록</button></div>`);

  const items = sortedItems();
  const over = items.filter((x) => x.s.state === 'overdue').length;
  const soon = items.filter((x) => x.s.state === 'soon').length;
  const summary = !items.length ? '정비 항목을 추가하세요' : over || soon ? [over && `${over}건 기한 지남`, soon && `${soon}건 곧 할 때`].filter(Boolean).join(' · ') : '모두 정상';

  const recent = [
    ...ofCar('readings').map((r) => ({ date: r.date, t: '주행거리', d: `${fmtKm(r.odometer)} km`, by: r.by })),
    ...ofCar('records').map((r) => ({ date: r.date, t: '정비', d: `${r.name}${r.cost ? ' · ' + fmtWon(r.cost) : ''}`, by: r.by })),
    ...ofCar('fuel').map((f) => ({ date: f.date, t: '주유', d: `${fmt1(f.liters)} L${fuelCost(f) ? ' · ' + fmtWon(fuelCost(f)) : ''}`, by: f.by })),
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 5);

  return `<div class="stack">
    ${notices.join('')}
    <div class="quick">
      <button class="btn" data-action="add-reading">${ICON.gauge}주행거리</button>
      <button class="btn" data-action="add-record">${ICON.wrench}정비 완료</button>
      <button class="btn" data-action="add-fuel">${ICON.fuel}주유</button>
      <button class="btn" data-tab-go="trips">${ICON.route}경로</button>
    </div>
    <div class="grid2 grid4">
      ${stat('현재 주행거리', fmtKm(cur), 'km', lastObs ? `${fmtD(lastObs.date)} 기록` : '')}
      ${stat('평균 주행', p ? fmt1(p) : '—', p ? 'km/일' : '', p ? '최근 90일 기준' : '기록 2개 필요')}
      ${stat('이번 달 주행', fmtKm(kmInMonth(month, obs)), 'km')}
      ${stat('이번 달 주유비', fs.monthCost ? fmtKm(fs.monthCost) : '0', '원')}
    </div>
    ${favPanel()}
    <section class="panel">
      <div class="panel-head"><div><h2>다음 정비</h2><div class="sub">${summary}</div></div><button class="btn ghost" data-tab-go="maintenance">전체 보기</button></div>
      ${
        items.length
          ? `<ul class="list">${items.slice(0, 3).map(({ it, s }) => itemRow(it, s)).join('')}</ul>${
              items.length > 3 ? `<div class="small muted" style="margin-top:6px">일정에 ${items.length - 3}건 더 있음</div>` : ''
            }`
          : empty('아직 예정된 정비가 없습니다', '엔진오일, 타이어 위치 교환, 정기검사처럼 항목을 추가하면 남은 기간을 세어 드립니다.', '<button class="btn primary" data-action="add-item">정비 항목 추가</button>')
      }
    </section>
    ${homeCostPanel()}
    <section class="panel">
      <div class="panel-head"><h2>최근 기록</h2></div>
      ${
        recent.length
          ? `<ul class="list">${recent
              .map((r) => `<li><div class="grow"><div class="title">${esc(r.d)}</div><div class="meta">${r.t}${byTag(r)}</div></div><div class="right small muted num">${fmtD(r.date)}</div></li>`)
              .join('')}</ul>`
          : empty('아직 기록이 없습니다', '계기판 숫자를 그대로 적어 주세요. 일주일에 10초면 충분합니다.')
      }
    </section>
  </div>`;
}

/* ───────────── 비용 통계 ───────────── */
// 만원 단위 짧은 표기(그래프 글자용)
const fmtMan = (n) => (!n ? '' : n >= 100000 ? `${Math.round(n / 10000)}만` : n >= 10000 ? `${(Math.round(n / 1000) / 10).toFixed(1)}만` : `${Math.round(n / 1000)}천`);
function kmInYear(year, cid) {
  const o = observations(cid);
  let sum = 0;
  for (let m = 1; m <= 12; m++) sum += kmInMonth(`${year}-${pad(m)}`, o);
  return sum;
}
function costData(year, cids) {
  const months = Array.from({ length: 12 }, (_, i) => ({ label: `${i + 1}월`, short: String(i + 1), fuel: 0, maint: 0 }));
  let fuel = 0, maint = 0, local = 0, liters = 0;
  const stations = new Map();
  const perCar = new Map(cids.map((c) => [c, 0]));
  for (const f of state.fuel) {
    if (!cids.includes(f.carId) || !f.date.startsWith(year)) continue;
    const c = fuelCost(f);
    fuel += c;
    liters += f.liters;
    if (f.localPay) local += c;
    months[Number(f.date.slice(5, 7)) - 1].fuel += c;
    perCar.set(f.carId, perCar.get(f.carId) + c);
    if (f.station && f.pricePerLiter) {
      const st = stations.get(f.station) || { name: f.station, n: 0, sum: 0 };
      st.n++;
      st.sum += f.pricePerLiter;
      stations.set(f.station, st);
    }
  }
  for (const r of state.records) {
    if (!cids.includes(r.carId) || !r.date.startsWith(year) || !r.cost) continue;
    maint += r.cost;
    months[Number(r.date.slice(5, 7)) - 1].maint += r.cost;
    perCar.set(r.carId, perCar.get(r.carId) + r.cost);
  }
  const km = cids.reduce((sum, c) => sum + kmInYear(year, c), 0);
  return { months, fuel, maint, total: fuel + maint, local, liters, km, perCar, stations: [...stations.values()].sort((a, b) => b.n - a.n).slice(0, 5) };
}
// 월별 주유비 + 정비비 쌓은 막대
function costChart(months) {
  const W = 640, H = 230, T = 30, B = 34, gap = 8;
  const max = Math.max(...months.map((m) => m.fuel + m.maint), 1);
  const bw = (W - gap * (months.length + 1)) / months.length;
  const sc = (v) => (v / max) * (H - T - B);
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="월별 차량비 막대그래프">
    <line class="axis" x1="0" y1="${H - B}" x2="${W}" y2="${H - B}"/>
    ${months
      .map((m, i) => {
        const x = gap + i * (bw + gap);
        const hf = sc(m.fuel), hm = sc(m.maint);
        return `<rect class="bar-rect" x="${x.toFixed(1)}" y="${(H - B - hf).toFixed(1)}" width="${bw.toFixed(1)}" height="${hf.toFixed(1)}" rx="4"/>
          <rect class="bar-maint" x="${x.toFixed(1)}" y="${(H - B - hf - hm).toFixed(1)}" width="${bw.toFixed(1)}" height="${hm.toFixed(1)}" rx="4"/>
          <text x="${(x + bw / 2).toFixed(1)}" y="${(H - B - hf - hm - 6).toFixed(1)}" text-anchor="middle">${fmtMan(m.fuel + m.maint)}</text>
          <text x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${m.short}</text>`;
      })
      .join('')}
  </svg>`;
}
// 날짜별 값 꺾은선 (유가 추이)
function valueChart(points, fmtV, label) {
  const W = 640, H = 220, L = 92, R = 12, T = 16, B = 38;
  const x0 = parseD(points[0].date).getTime();
  const x1 = Math.max(parseD(points[points.length - 1].date).getTime(), x0 + 864e5);
  let y0 = Math.min(...points.map((p) => p.v)), y1 = Math.max(...points.map((p) => p.v));
  if (y1 - y0 < 20) { y0 -= 10; y1 += 10; }
  const sx = (d) => L + ((parseD(d).getTime() - x0) / (x1 - x0)) * (W - L - R);
  const sy = (v) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${sx(p.date).toFixed(1)},${sy(p.v).toFixed(1)}`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">
    <line class="axis" x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}"/>
    <path class="line" d="${path}"/>
    ${points.length <= 60 ? points.map((p) => `<circle class="dot" cx="${sx(p.date).toFixed(1)}" cy="${sy(p.v).toFixed(1)}" r="3.5"/>`).join('') : ''}
    <text x="${L - 8}" y="${sy(y1) + 7}" text-anchor="end">${fmtV(y1)}</text>
    <text x="${L - 8}" y="${sy(y0) + 7}" text-anchor="end">${fmtV(y0)}</text>
    <text x="${L}" y="${H - 8}">${fmtD(points[0].date)}</text>
    <text x="${W - R}" y="${H - 8}" text-anchor="end">${fmtD(points[points.length - 1].date)}</text>
  </svg>`;
}
function homeCostPanel() {
  const year = today().slice(0, 4);
  const d = costData(year, [carId()]);
  if (!d.total) return '';
  return `<section class="panel">
      <div class="panel-head"><div><h2>올해 차량비 <span class="num">${fmtWon(d.total)}</span></h2><div class="sub">주유 ${fmtWon(d.fuel)} · 정비 ${fmtWon(d.maint)}${d.km ? ` · km당 ${fmtKm(d.total / d.km)}원` : ''}</div></div><button class="btn ghost" data-action="stats">통계</button></div>
    </section>`;
}
function viewStats() {
  let scope = state.vehicles.length > 1 ? 'all' : 'car';
  const years = [...new Set([today().slice(0, 4), ...state.fuel.map((f) => f.date.slice(0, 4)), ...state.records.map((r) => r.date.slice(0, 4))])].sort().reverse().slice(0, 4);
  let year = years[0];
  const draw = (b) => {
    const cids = scope === 'all' ? state.vehicles.map((v) => v.id) : [carId()];
    const d = costData(year, cids);
    const since = addMonths(today(), -12);
    // 단가 추이는 지금 차와 같은 연료의 차들만, 같은 날은 평균으로 (휘발유·경유를 섞지 않도록)
    const ft = car().fuelType;
    const sameFuel = state.vehicles.filter((v) => v.fuelType === ft).map((v) => v.id);
    const byDay = new Map();
    for (const f of state.fuel) {
      if (!sameFuel.includes(f.carId) || !f.pricePerLiter || f.date < since) continue;
      const x = byDay.get(f.date) || { n: 0, sum: 0 };
      x.n++;
      x.sum += f.pricePerLiter;
      byDay.set(f.date, x);
    }
    const prices = [...byDay].sort((a, b) => a[0].localeCompare(b[0])).map(([date, x]) => ({ date, v: Math.round(x.sum / x.n) }));
    const monthsWithCost = d.months.filter((m) => m.fuel + m.maint).length;
    b.innerHTML = `
      ${state.vehicles.length > 1 ? `<div class="seg" role="group" aria-label="차 범위">
        <button type="button" class="chip ${scope === 'all' ? 'on' : ''}" data-scope="all" aria-pressed="${scope === 'all'}">모든 차</button>
        <button type="button" class="chip ${scope === 'car' ? 'on' : ''}" data-scope="car" aria-pressed="${scope === 'car'}">${esc(car().nickname)}</button></div>` : ''}
      <div class="chips-pick">${years.map((y) => `<button type="button" class="chip ${y === year ? 'on' : ''}" data-year="${y}" aria-pressed="${y === year}">${y}년</button>`).join('')}</div>
      <div class="grid2">
        ${stat('합계', fmtKm(d.total), '원', monthsWithCost ? `월평균 ${fmtWon(d.total / monthsWithCost)}` : '')}
        ${stat('km당 비용', d.km && d.total ? fmtKm(d.total / d.km) : '—', d.km && d.total ? '원' : '', d.km ? `${fmtKm(d.km)} km 주행` : '주행거리 기록 필요')}
        ${stat('주유비', fmtKm(d.fuel), '원', d.liters ? `${fmt1(d.liters)} L` : '')}
        ${stat('정비비', fmtKm(d.maint), '원')}
      </div>
      ${d.local ? `<div class="small muted">지역화폐로 결제한 주유비 ${fmtWon(d.local)}</div>` : ''}
      <div>
        <h3 style="margin:4px 0 2px;font-size:15px">월별 차량비</h3>
        <div class="small muted legend-row"><span class="legend fuel" style="margin-left:0"></span>주유<span class="legend maint"></span>정비</div>
        ${d.total ? costChart(d.months) : empty('이 해에는 비용 기록이 없습니다', '주유 금액이나 정비 비용을 넣으면 여기에 모입니다.')}
      </div>
      ${scope === 'all' && state.vehicles.length > 1 && d.total ? `<ul class="list">${sortedCars().map((v) => `<li><div class="grow"><div class="title">${esc(v.nickname)}</div></div><div class="right num">${fmtWon(d.perCar.get(v.id) || 0)}</div></li>`).join('')}</ul>` : ''}
      <div>
        <h3 style="margin:4px 0;font-size:15px">${esc(ft)} 단가 추이 <span class="small muted">최근 12개월</span></h3>
        ${prices.length >= 2 ? valueChart(prices, (v) => `${fmtKm(v)}원`, '리터당 단가 추이') : empty('추이를 그리려면 날짜가 다른 주유 기록이 더 필요합니다', '같은 연료의 주유 기록이 서로 다른 날짜로 2번 이상 있으면 단가 추이가 그려집니다.')}
      </div>
      ${d.stations.length ? `<div><h3 style="margin:4px 0;font-size:15px">자주 간 주유소 평균 단가 <span class="small muted">${year}년</span></h3>
        <ul class="list">${d.stations.map((st) => `<li><div class="grow"><div class="title">${esc(st.name)}</div><div class="meta">${st.n}회</div></div><div class="right num">${fmtKm(st.sum / st.n)}원/L</div></li>`).join('')}</ul></div>` : ''}`;
    b.querySelectorAll('[data-scope]').forEach((c) => c.addEventListener('click', () => { scope = c.dataset.scope; draw(b); }));
    b.querySelectorAll('[data-year]').forEach((c) => c.addEventListener('click', () => { year = c.dataset.year; draw(b); }));
  };
  openModal({
    title: '비용 통계',
    desc: '주유비(결제 금액)와 정비 기록의 비용을 모아 봅니다.',
    actions: '<button type="button" class="btn primary" data-close>닫기</button>',
    onOpen: draw,
  });
}

/* ───────────── 휴대폰 캘린더로 정비 일정 내보내기 (.ics) ───────────── */
function exportCalendar() {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//garage-log//KO', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:차계부 정비 일정'];
  const icsText = (t) => String(t).replace(/[\\;,]/g, (c) => '\\' + c).replace(/\n/g, '\\n');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  let n = 0;
  for (const v of sortedCars()) {
    for (const { it, s } of sortedItems(v.id)) {
      // 날짜 기한과 주행 페이스 예상일 중 먼저 오는 날
      let date = s.next || s.dueDate;
      if (s.state === 'none') continue;
      // 주행거리나 날짜로 이미 지났으면(예상일이 없거나 미래로 잡혀 있어도) 내일 일정으로 넣음
      const late = s.state === 'overdue' || (!!date && date < today());
      if (!date && !late) continue;
      if (late) date = addDays(today(), 1); // 이미 지난 일정은 내일로
      const guess = !late && !it.dueDate && !!s.projDate && s.next === s.projDate && s.projDate !== s.dueDate;
      const d = date.replaceAll('-', '');
      const end = addDays(date, 1).replaceAll('-', '');
      const desc = [late ? '기한이 지났습니다.' : '', itemDetail(s), guess ? '주행 페이스로 계산한 예상일입니다.' : '', '차계부 앱에서 내보냄'].filter(Boolean).join('\n');
      lines.push(
        'BEGIN:VEVENT',
        `UID:${it.id}@garage-log`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${d}`,
        `DTEND;VALUE=DATE:${end}`,
        `SUMMARY:${icsText(`🔧 ${v.nickname} · ${it.name}${guess ? ' (예상)' : ''}`)}`,
        `DESCRIPTION:${icsText(desc)}`,
        'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(it.name)}`, 'TRIGGER:-P6DT15H', 'END:VALARM',
        'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(it.name)}`, 'TRIGGER:-PT15H', 'END:VALARM',
        'END:VEVENT'
      );
      n++;
    }
  }
  lines.push('END:VCALENDAR');
  if (!n) return toast('캘린더에 넣을 일정이 없습니다. 정비 항목에 마지막 정비나 만기일을 넣어 주세요.');
  // 캘린더 파일 규칙: 한 줄이 75바이트를 넘으면 접어서 다음 줄을 공백으로 시작
  const enc = new TextEncoder();
  const fold = (line) => {
    const out = [];
    let cur = '';
    for (const ch of line) {
      if (enc.encode(cur + ch).length > (out.length ? 74 : 75)) {
        out.push(cur);
        cur = ch;
      } else cur += ch;
    }
    out.push(cur);
    return out.join('\r\n ');
  };
  const ics = lines.map(fold).join('\r\n') + '\r\n';
  const name = `차계부-정비일정-${today()}.ics`;
  const file = new File([ics], name, { type: 'text/calendar' });
  confirmBox(
    `정비 일정 ${n}건을 캘린더 파일로 만들까요?`,
    '파일을 열면 휴대폰 캘린더에 일정이 추가되고, 7일 전과 전날 오전 9시에 알림이 옵니다. 날짜가 바뀌면 다시 내보내세요(같은 일정은 새 날짜로 바뀝니다). 아이폰에서 홈 화면 앱으로 잘 안 열리면 사파리에서 열어 주세요.',
    '파일 만들기',
    async () => {
      if (navigator.canShare && navigator.canShare({ files: [file] }) && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
        try {
          await navigator.share({ files: [file], title: '차계부 정비 일정' });
          return;
        } catch (e) {
          if (e.name === 'AbortError') return;
        }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('캘린더 파일을 만들었습니다. 파일을 열어 캘린더에 추가하세요.');
    }
  );
}

/* ───────────── 화면: 정비 ───────────── */
function viewMaintenance() {
  const items = sortedItems();
  const records = ofCar('records').sort((a, b) => b.date.localeCompare(a.date) || (b.odometer ?? 0) - (a.odometer ?? 0));
  const total = records.reduce((s, r) => s + (r.cost || 0), 0);
  return `<div class="stack">
    <section class="panel">
      <div class="panel-head"><div><h2>정비 일정</h2><div class="sub">현재 ${fmtKm(currentKm())} km, 오늘 ${fmtD(today())} 기준</div></div><button class="btn small" data-action="add-item">항목 추가</button></div>
      ${items.some((x) => x.s.next || x.s.dueDate) ? '<button class="btn ghost small" data-action="calendar" style="justify-self:start;margin:-4px 0 6px">📅 휴대폰 캘린더에 정비 일정 넣기</button>' : ''}
      ${
        items.length
          ? `<ul class="list">${items.map(({ it, s }) => itemRow(it, s)).join('')}</ul>`
          : empty('정비 일정이 비어 있습니다', '엔진오일과 타이어 위치 교환부터 시작해 보세요.', '<button class="btn primary" data-action="add-item">정비 항목 추가</button>')
      }
    </section>
    <section class="panel">
      <div class="panel-head"><div><h2>정비 이력</h2><div class="sub">기록 ${records.length}건${total ? ` · 합계 ${fmtWon(total)}` : ''}</div></div><button class="btn small" data-action="add-record">정비 기록</button></div>
      ${
        records.length
          ? `<ul class="list">${records
              .map(
                (r) => `<li><div class="grow click-row" role="button" tabindex="0" data-action="edit-record" data-id="${esc(r.id)}" aria-label="${esc(r.name)} 기록 고치기"><div class="title">${esc(r.name)}</div><div class="meta num">${fmtD(r.date)}${r.odometer != null ? ` · ${fmtKm(r.odometer)} km` : ''}${
                  r.note ? ` · ${esc(r.note)}` : ''
                }${byTag(r)}</div></div><div class="right num">${r.cost ? fmtWon(r.cost) : ''}</div></li>`
              )
              .join('')}</ul>`
          : empty('아직 정비 기록이 없습니다', '정비를 기록하면 해당 항목의 주기가 자동으로 새로 시작됩니다.')
      }
    </section>
  </div>`;
}

/* ───────────── 화면: 주행거리 ───────────── */
function lineChart(points) {
  const W = 640, H = 240, L = 92, R = 12, T = 16, B = 38;
  const x0 = parseD(points[0].date).getTime();
  const x1 = Math.max(parseD(points[points.length - 1].date).getTime(), x0 + 864e5);
  const ys = points.map((p) => p.odometer);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 - y0 < 10) { y0 -= 5; y1 += 5; }
  const sx = (d) => L + ((parseD(d).getTime() - x0) / (x1 - x0)) * (W - L - R);
  const sy = (v) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${sx(p.date).toFixed(1)},${sy(p.odometer).toFixed(1)}`).join('');
  const area = `${path}L${sx(points[points.length - 1].date).toFixed(1)},${H - B}L${sx(points[0].date).toFixed(1)},${H - B}Z`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="주행거리 추이 그래프">
    <line class="axis" x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}"/>
    <path class="area" d="${area}"/><path class="line" d="${path}"/>
    ${points.length <= 40 ? points.map((p) => `<circle class="dot" cx="${sx(p.date).toFixed(1)}" cy="${sy(p.odometer).toFixed(1)}" r="3"/>`).join('') : ''}
    <text x="${L - 8}" y="${sy(y1) + 7}" text-anchor="end">${fmtKm(y1)}</text>
    <text x="${L - 8}" y="${sy(y0) + 7}" text-anchor="end">${fmtKm(y0)}</text>
    <text x="${L}" y="${H - 8}">${fmtD(points[0].date)}</text>
    <text x="${W - R}" y="${H - 8}" text-anchor="end">${fmtD(points[points.length - 1].date)}</text>
  </svg>`;
}
function barChart(data) {
  const W = 640, H = 220, T = 30, B = 34, gap = 14;
  const max = Math.max(...data.map((d) => d.km), 1);
  const bw = (W - gap * (data.length + 1)) / data.length;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="월별 주행거리 막대그래프">
    <line class="axis" x1="0" y1="${H - B}" x2="${W}" y2="${H - B}"/>
    ${data
      .map((d, i) => {
        const h = (d.km / max) * (H - T - B);
        const x = gap + i * (bw + gap);
        return `<rect class="bar-rect" x="${x.toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="6"/>
          <text x="${(x + bw / 2).toFixed(1)}" y="${(H - B - h - 6).toFixed(1)}" text-anchor="middle">${d.km ? fmtKm(d.km) : ''}</text>
          <text x="${(x + bw / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle">${d.label}</text>`;
      })
      .join('')}
  </svg>`;
}
function viewMileage() {
  const obs = observations();
  const p = pace();
  const readings = ofCar('readings').sort((a, b) => byDateKm(b, a));
  const asc = ofCar('readings').sort(byDateKm);
  const prevOf = new Map(asc.map((r, i) => [r.id, i ? asc[i - 1] : null]));
  const months = monthlyKm(6);
  const first = obs[0];
  return `<div class="stack">
    <div class="grid2 grid4">
      ${stat('현재 주행거리', fmtKm(currentKm()), 'km')}
      ${stat('평균 주행', p ? fmt1(p) : '—', p ? 'km/일' : '', p ? `월 약 ${fmtKm(p * 30.4)} km` : '기록 2개 필요')}
      ${stat('이번 달', fmtKm(kmInMonth(today().slice(0, 7), obs)), 'km')}
      ${stat('누적 주행', first ? fmtKm(currentKm() - first.odometer) : '0', 'km', first ? `${fmtD(first.date)}부터` : '')}
    </div>
    <section class="panel">
      <div class="panel-head"><h2>주행거리 추이</h2><button class="btn small primary" data-action="add-reading">기록 추가</button></div>
      ${obs.length >= 2 ? lineChart(obs) : empty('기록이 부족합니다', '날짜가 다른 기록이 두 개 있으면 그래프와 하루 평균 주행거리가 나타납니다.')}
    </section>
    <section class="panel">
      <div class="panel-head"><h2>월별 주행거리</h2><span class="sub">최근 6개월</span></div>
      ${months.some((m) => m.km) ? barChart(months) : empty('월별 주행거리가 없습니다', '여러 달에 걸쳐 기록하면 월별 합계가 채워집니다.')}
    </section>
    <section class="panel">
      <div class="panel-head"><div><h2>주행거리 기록</h2><div class="sub">최신순 · ${readings.length}건</div></div></div>
      ${
        readings.length
          ? `<ul class="list">${readings
              .map((r) => {
                const prev = prevOf.get(r.id);
                return `<li><div class="grow click-row" role="button" tabindex="0" data-action="edit-reading" data-id="${esc(r.id)}" aria-label="${fmtD(r.date)} 주행거리 기록 고치기"><div class="title num">${fmtKm(r.odometer)} km</div><div class="meta num">${fmtD(r.date)}${prev ? ` · 이전 대비 +${fmtKm(r.odometer - prev.odometer)} km` : ''}${
                  r.note ? ` · ${esc(r.note)}` : ''
                }${byTag(r)}</div></div></li>`;
              })
              .join('')}</ul>`
          : empty('아직 기록이 없습니다', '계기판 숫자를 그대로 적어 주세요.', '<button class="btn primary" data-action="add-reading">첫 기록 추가</button>')
      }
      <p class="small muted" style="margin:10px 0 0">주유·정비 기록에 적은 주행거리도 평균 주행 계산에 함께 쓰입니다.</p>
    </section>
  </div>`;
}

/* ───────────── 화면: 주유 ───────────── */
// 주유 내역: 연도를 고르고 월별로 접고 펼침. 직접 누르지 않았으면 그해의 가장 최근 달만 펼칩니다.
let fuelUi = { car: null, year: null, open: new Map() };
function fuelMonths(rows) {
  const id = car()?.id;
  if (fuelUi.car !== id) fuelUi = { car: id, year: null, open: new Map() };
  const years = [...new Set(rows.map((f) => f.date.slice(0, 4)))].sort().reverse();
  const year = years.includes(fuelUi.year) ? fuelUi.year : years[0];
  const months = new Map();
  for (const f of rows) {
    if (f.date.slice(0, 4) !== year) continue;
    const k = f.date.slice(0, 7);
    if (!months.has(k)) months.set(k, []);
    months.get(k).push(f);
  }
  const keys = [...months.keys()].sort().reverse();
  const list = keys.map((k) => ({ k, rows: months.get(k), open: fuelUi.open.has(k) ? fuelUi.open.get(k) : k === keys[0] }));
  return { years, year, list };
}
function fuelRow(f, fs) {
  const e = fs.eco.get(f.id);
  return `<li><div class="grow click-row" role="button" tabindex="0" data-action="edit-fuel" data-id="${esc(f.id)}" aria-label="${fmtD(f.date)} 주유 기록 고치기">
      <div class="title num">${fmt1(f.liters)} L${f.pricePerLiter ? ` · ${fmtKm(f.pricePerLiter)}원/L` : ''} ${f.fullTank ? '<span class="badge none">가득</span>' : ''} ${
        f.localPay ? '<span class="badge accent">지역화폐</span>' : ''
      }</div>
      <div class="meta num">${fmtD(f.date)} · ${fmtKm(f.odometer)} km${f.station ? ` · ${esc(f.station)}` : ''}${f.note ? ` · ${esc(f.note)}` : ''}${byTag(f)}</div>
    </div>
    <div class="right num"><div>${fuelCost(f) ? fmtWon(fuelCost(f)) : ''}</div><div class="small muted">${e ? `${fmt1(e)} km/L` : ''}</div></div>
    </li>`;
}
function fuelHistory(rows, fs) {
  if (!rows.length)
    return `<div class="panel-head"><div><h2>주유 내역</h2><div class="sub">0건</div></div></div>${empty('아직 주유 기록이 없습니다', '가득 주유를 두 번 기록하면 실제 연비가 나옵니다.', '<button class="btn primary" data-action="add-fuel">첫 주유 기록</button>')}`;
  const { years, year, list } = fuelMonths(rows);
  const cost = (l) => l.reduce((t, f) => t + (fuelCost(f) || 0), 0);
  const inYear = list.flatMap((m) => m.rows);
  const all = list.every((m) => m.open);
  return `<div class="panel-head"><div><h2>주유 내역${years.length > 1 ? ` <span class="muted small">전체 ${rows.length}건</span>` : ''}</h2><div class="sub num">${year}년 ${inYear.length}건${cost(inYear) ? ` · ${fmtWon(cost(inYear))}` : ''}</div></div>
      <button type="button" class="btn small nowrap" data-action="fuel-all" data-id="${all ? 'close' : 'open'}">${all ? '모두 접기' : '모두 펼치기'}</button></div>
    <div class="chips fuel-years" role="group" aria-label="연도">${years
      .map((y) => `<button type="button" class="chip ${y === year ? 'on' : ''}" data-action="fuel-year" data-id="${y}" aria-pressed="${y === year}">${y}년</button>`)
      .join('')}</div>
    ${list
      .map(
        (m) => `<div class="fuel-month"><button type="button" class="month-head" data-action="fuel-month" data-id="${m.k}" aria-expanded="${m.open}">
          <span class="chev" aria-hidden="true"></span><span class="grow"><b>${Number(m.k.slice(5))}월</b> <span class="muted small num">${m.rows.length}건 · ${fmt1(m.rows.reduce((t, f) => t + (f.liters || 0), 0))} L</span></span>
          <b class="num">${cost(m.rows) ? fmtWon(cost(m.rows)) : ''}</b></button>${m.open ? `<ul class="list">${m.rows.map((f) => fuelRow(f, fs)).join('')}</ul>` : ''}</div>`
      )
      .join('')}`;
}
// 내역 부분만 다시 그려 화면 위치와 초점을 유지
function paintFuelHistory(action, id) {
  const box = $('#fuelHist');
  if (!box) return;
  box.innerHTML = fuelHistory(ofCar('fuel').sort((a, b) => byDateKm(b, a)), fuelStats());
  (box.querySelector(`[data-action="${action}"][data-id="${id}"]`) || box.querySelector(`[data-action="${action}"]`))?.focus({ preventScroll: true });
}

function viewFuel() {
  const fs = fuelStats();
  const rows = ofCar('fuel').sort((a, b) => byDateKm(b, a));
  return `<div class="stack">
    <div class="grid2 grid4">
      ${stat('평균 연비', fs.avg ? fmt1(fs.avg) : '—', fs.avg ? 'km/L' : '', fs.avg ? '가득 주유 기준' : '가득 주유 2회 필요')}
      ${stat('이번 달 주유비', fmtKm(fs.monthCost), '원')}
      ${stat('누적 주유량', fmt1(fs.totalLiters), 'L', fs.totalCost ? `합계 ${fmtWon(fs.totalCost)}` : '')}
      ${stat('최근 단가', fs.lastPrice ? fmtKm(fs.lastPrice) : '—', fs.lastPrice ? '원/L' : '')}
    </div>
    <div class="btn-row">
      <button class="btn primary" data-action="add-fuel">주유 기록</button>
      <button class="btn" data-action="fav-near">주변 주유소</button>
      <button class="btn" data-action="localpay">지역화폐 가맹 주유소</button>
      <button class="btn" data-action="stats">비용 통계</button>
    </div>
    ${favPanel()}
    <section class="panel">
      <div id="fuelHist">${fuelHistory(rows, fs)}</div>
      <p class="small muted" style="margin:10px 0 0">연비는 직전 가득 주유부터 이번 가득 주유까지 달린 거리를, 그 사이 넣은 기름 전체(부분 주유 포함)로 나눠 계산합니다.</p>
    </section>
  </div>`;
}

/* ───────────── 화면: 주행 ───────────── */
function routePath(points, w, h, padPx = 6) {
  if (!points || points.length < 2) return '';
  // 아주 긴 경로에서도 멈추지 않도록 펼침(...) 대신 한 번씩 훑어 최소·최대를 구함
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const spanX = Math.max((maxLng - minLng) * k, 1e-6);
  const spanY = Math.max(maxLat - minLat, 1e-6);
  const scale = Math.min((w - padPx * 2) / spanX, (h - padPx * 2) / spanY);
  const ox = (w - spanX * scale) / 2, oy = (h - spanY * scale) / 2;
  return points
    .map((p, i) => `${i ? 'L' : 'M'}${(ox + (p.lng - minLng) * k * scale).toFixed(1)},${(h - oy - (p.lat - minLat) * scale).toFixed(1)}`)
    .join('');
}
function durText(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m}분`;
}
function clockText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return `${h ? h + ':' : ''}${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}
function viewTrips() {
  const trips = ofCar('trips').sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const totalKm = trips.reduce((s, t) => s + t.distanceKm, 0);
  const otherCar = rec.active && rec.carId !== carId();
  return `<div class="stack">
    <section class="panel rec">
      ${
        rec.active
          ? `<div class="small muted"><span class="pulse"></span>${esc(carById(rec.carId)?.nickname ?? '')} 기록 중</div>
             <div class="big num" id="recKm">${fmt1(trackKm(rec.points))} km</div>
             <div class="muted num" id="recTime">${clockText(Date.now() - Date.parse(rec.startedAt))}</div>
             <div class="small muted" id="recStatus" style="margin:6px 0 12px">${recStatusText()}</div>
             <div class="btn-row" style="justify-content:center"><button class="btn primary" data-action="trip-stop">정지하고 저장</button><button class="btn" data-action="trip-cancel">취소</button></div>`
          : `<h2 style="margin:0 0 4px">경로 기록하기</h2>
             <p class="small muted" style="margin:0 0 12px">출발 전에 시작하세요. <b>${esc(car().nickname)}</b>에 기록됩니다.</p>
             ${rec.status === 'denied' ? '<p class="form-error">위치 권한이 꺼져 있습니다. 브라우저 설정에서 허용하면 주행을 기록할 수 있습니다.</p>' : ''}
             ${rec.status === 'unsupported' ? '<p class="form-error">이 브라우저는 위치 기능을 지원하지 않습니다.</p>' : ''}
             <button class="btn primary" data-action="trip-start">기록 시작</button>`
      }
      ${otherCar ? '<p class="small muted" style="margin:10px 0 0">지금 보고 있는 차와 다른 차의 주행을 기록하는 중입니다.</p>' : ''}
      <p class="small muted" style="margin:12px 0 0">기록은 앱을 열어 둔 동안에만 됩니다. 기록 중에는 화면이 꺼지지 않게 유지합니다(지원 브라우저).</p>
    </section>
    <section class="panel">
      <div class="panel-head"><div><h2>저장된 경로</h2><div class="sub">${trips.length}회${totalKm ? ` · 합계 ${fmt1(totalKm)} km` : ''}</div></div></div>
      ${
        trips.length
          ? `<ul class="list">${trips
              .map(
                (t) => `<li><svg class="route" viewBox="0 0 64 44" aria-hidden="true"><path d="${routePath(t.points, 64, 44)}"/></svg>
                <div class="grow click-row" role="button" tabindex="0" data-action="view-trip" data-id="${esc(t.id)}"><div class="title num">${fmt1(t.distanceKm)} km</div>
                <div class="meta num">${fmtTime(t.startedAt)} · ${durText(Date.parse(t.endedAt) - Date.parse(t.startedAt))}${byTag(t)}</div></div>
                ${delBtn('del-trip', t.id, '주행 기록 삭제')}</li>`
              )
              .join('')}</ul>`
          : empty('아직 주행 기록이 없습니다', '주행을 기록하면 경로와 거리가 여기에 남습니다.')
      }
    </section>
  </div>`;
}

/* ───────────── 주행 기록기 (GPS) ───────────── */
const rec = { active: false, carId: null, startedAt: null, points: [], watchId: null, timer: null, acc: null, status: '', wake: null, savedAt: 0 };
// 기록 중인 경로를 틈틈이 저장해 두어, 휴대폰이 앱을 꺼도 다음에 열 때 살릴 수 있게 합니다.
function saveTripDraft() {
  if (!rec.active) return;
  rec.savedAt = Date.now();
  dbPut({ tripDraft: { carId: rec.carId, startedAt: rec.startedAt, points: rec.points, at: new Date().toISOString() } }).catch(() => {});
}
async function recoverTripDraft() {
  let d = null;
  try { d = await dbGet('tripDraft'); } catch (_) { return; }
  if (!d) return;
  await dbPut({ tripDraft: null }).catch(() => {});
  const points = Array.isArray(d.points) ? d.points.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng)) : [];
  const km = trackKm(points);
  if (points.length < 2 || km < 0.05 || !carById(d.carId)) return;
  const distanceKm = Number(km.toFixed(2));
  state.trips.push({ id: uid(), carId: d.carId, startedAt: d.startedAt, endedAt: d.at || d.startedAt, distanceKm, points, by: me() });
  await commit(`앱이 닫혀 저장되지 않았던 경로(${fmt1(distanceKm)} km)를 저장했습니다.`);
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && saveTripDraft());
window.addEventListener('pagehide', saveTripDraft);
function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function trackKm(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += haversineKm(points[i - 1], points[i]);
  return d;
}
function recStatusText() {
  if (rec.status === 'lost') return 'GPS 위치를 잃었습니다. 탁 트인 곳에서 잠시 기다리면 다시 잡힙니다.';
  if (rec.acc == null) return 'GPS 위치를 기다리는 중…';
  return `GPS 정확도 ±${rec.acc} m${rec.acc > 50 ? ' (정확도가 낮아 이 위치는 건너뜁니다)' : ''}`;
}
function updateRecUI() {
  if (tab !== 'trips') return;
  const km = $('#recKm'), tm = $('#recTime'), st = $('#recStatus');
  if (km) km.textContent = `${fmt1(trackKm(rec.points))} km`;
  if (tm) tm.textContent = clockText(Date.now() - Date.parse(rec.startedAt));
  if (st) st.textContent = recStatusText();
}
async function requestWake() {
  try {
    if ('wakeLock' in navigator && rec.active && document.visibilityState === 'visible') rec.wake = await navigator.wakeLock.request('screen');
  } catch (_) { /* 지원하지 않거나 거부됨 */ }
}
function startTrip() {
  if (!('geolocation' in navigator)) {
    rec.status = 'unsupported';
    render();
    return;
  }
  Object.assign(rec, { active: true, carId: carId(), startedAt: new Date().toISOString(), points: [], acc: null, status: '', savedAt: 0 });
  rec.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const c = pos.coords;
      rec.acc = Math.round(c.accuracy);
      rec.status = '';
      if (c.accuracy <= 50) {
        const pt = { lat: Number(c.latitude.toFixed(6)), lng: Number(c.longitude.toFixed(6)), t: Date.now() };
        const last = rec.points[rec.points.length - 1];
        const m = last ? haversineKm(last, pt) * 1000 : 0;
        const tooFast = last && m / Math.max(1, (pt.t - last.t) / 1000) > 70; // 시속 250km 넘는 튐은 GPS 오류로 봄
        // 정지 중 GPS 흔들림을 거리로 세지 않도록, 일정 거리 이상 움직였을 때만 지점을 추가
        if (!last || (!tooFast && m >= Math.max(12, c.accuracy * 0.6))) rec.points.push(pt);
      }
      updateRecUI();
      if (Date.now() - rec.savedAt > 15000) saveTripDraft();
    },
    (err) => {
      if (err.code === err.PERMISSION_DENIED) {
        stopTrip(false);
        rec.status = 'denied';
        render();
      } else {
        rec.status = 'lost';
        updateRecUI();
      }
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }
  );
  rec.timer = setInterval(updateRecUI, 1000);
  requestWake();
  render();
}
async function stopTrip(saveIt = true) {
  if (rec.watchId != null) navigator.geolocation.clearWatch(rec.watchId);
  clearInterval(rec.timer);
  try { await rec.wake?.release(); } catch (_) {}
  const { points, startedAt, carId: cid } = rec;
  Object.assign(rec, { active: false, carId: null, watchId: null, timer: null, wake: null, points: [], acc: null });
  await dbPut({ tripDraft: null }).catch(() => {});
  if (!saveIt) {
    render();
    return;
  }
  const km = trackKm(points);
  if (points.length < 2 || km < 0.05) {
    render();
    toast('주행이 너무 짧거나 GPS 지점이 없어 저장하지 않았습니다.');
    return;
  }
  const distanceKm = Number(km.toFixed(2));
  state.trips.push({ id: uid(), carId: cid, startedAt, endedAt: new Date().toISOString(), distanceKm, points, by: me() });
  await commit(`주행을 저장했습니다: ${fmt1(distanceKm)} km.`);
}
window.addEventListener('beforeunload', (e) => {
  if (rec.active) {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ───────────── 대화상자 ───────────── */
const modal = $('#modal');
const modalForm = $('#modalForm');
let modalSubmit = null;
function openModal({ title, desc = '', body = '', actions, onSubmit, onOpen }) {
  $('#modalTitle').textContent = title;
  $('#modalDesc').textContent = desc;
  $('#modalBody').innerHTML = body;
  $('#modalError').textContent = '';
  odoOkKey = '';
  $('#modalActions').innerHTML =
    actions ?? '<button type="button" class="btn" data-close>취소</button><button type="submit" class="btn primary">저장</button>';
  modalSubmit = onSubmit || null;
  if (!modal.open) modal.showModal();
  $('#modalBody').scrollTop = 0;
  if (onOpen) onOpen($('#modalBody'));
}
modalForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fn = modalSubmit;
  if (!fn) return modal.close();
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  try {
    const err = await fn(new FormData(modalForm), btn?.value);
    if (err) {
      const box = $('#modalError');
      box.textContent = err;
      box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    if (modalSubmit !== fn) return; // 확인 창 등 다른 대화상자로 바뀐 경우 닫지 않음
    if (err === false) return; // 같은 대화상자를 다시 그린 경우
    modal.close();
  } finally {
    if (btn) btn.disabled = false;
  }
});
modal.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) modal.close();
  else if (e.target === modal) modal.close(); // 바깥 클릭
});
// 입력을 고치기 시작하면 이전 오류 문구를 지웁니다.
modalForm.addEventListener('input', () => {
  const box = $('#modalError');
  if (box.textContent) box.textContent = '';
});
$('#modalError').setAttribute('role', 'alert');
let needRender = false;
modal.addEventListener('close', () => {
  modalSubmit = null;
  if (needRender) {
    needRender = false;
    render();
  }
});

function confirmBox(title, desc, label, run) {
  openModal({
    title,
    desc,
    actions: `<button type="button" class="btn" data-close>취소</button><button type="submit" class="btn primary" style="background:var(--bad);border-color:var(--bad)">${esc(label)}</button>`,
    onSubmit: async () => {
      await run();
    },
  });
}

// 수정 화면의 버튼: 삭제 · 취소 · 저장
const editActions = (isEdit, saveLabel = '저장') =>
  `${isEdit ? '<button type="submit" class="btn danger" value="delete">삭제</button><span class="spacer"></span>' : ''}<button type="button" class="btn" data-close>취소</button><button type="submit" class="btn primary" value="save">${saveLabel}</button>`;
const field = (label, input, hint = '') => `<label class="field"><span>${label}</span>${input}${hint ? `<small>${hint}</small>` : ''}</label>`;
const inputNum = (name, value, ph = '', mode = 'numeric') =>
  `<input name="${name}" type="text" inputmode="${mode}" autocomplete="off" value="${esc(value ?? '')}" placeholder="${esc(ph)}">`;
const inputText = (name, value, ph = '', extra = '') => `<input name="${name}" type="text" value="${esc(value ?? '')}" placeholder="${esc(ph)}" ${extra}>`;
const inputDate = (name, value) => `<input name="${name}" type="date" value="${esc(value ?? today())}" max="${addDays(today(), 1)}">`;
const carNote = () => (state.vehicles.length > 1 ? `<div class="notice info small" style="padding:8px 12px"><b>${esc(car().nickname)}</b>에 기록합니다.</div>` : '');

/* ───────────── 양식: 차 정보 ───────────── */
async function resizePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const max = 640;
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k);
    c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.8);
  } finally {
    URL.revokeObjectURL(url);
  }
}
function formVehicle(id) {
  const v = id ? carById(id) : null;
  let photo = v?.photo ?? null;
  const fuels = ['휘발유', '경유', 'LPG', '하이브리드', '전기'];
  openModal({
    title: v ? '차 정보' : '차 등록하기',
    desc: v ? '' : '기본 정보만 입력하세요. 나중에 모두 수정할 수 있습니다.',
    body: `
      ${field('별명 *', inputText('nickname', v?.nickname, state.vehicles.length ? '예: 아내 차' : '예: 출퇴근차', 'maxlength="30"'))}
      <div class="grid2">${field('제조사', inputText('make', v?.make, '현대'))}${field('모델', inputText('model', v?.model, '아반떼'))}</div>
      <div class="grid2">${v ? field('등록할 때 주행거리 (km) *', inputNum('odometer', v.odometer, '예: 45,200'), `지금은 <b>${fmtKm(currentKm(v.id))} km</b>(최근 기록 기준). 새 숫자는 주행거리 탭에서 기록하세요.`) : field('현재 주행거리 (km) *', inputNum('odometer', '', '예: 45,200'), '지금 계기판 숫자')}
      ${field('연료', `<select name="fuelType">${fuels.map((f) => `<option ${(v?.fuelType ?? '휘발유') === f ? 'selected' : ''}>${f}</option>`).join('')}</select>`)}</div>
      ${v ? `<div class="grid2">${field('미리 알림 (일)', inputNum('remindDays', v.remindDays ?? 30))}${field('미리 알림 (km)', inputNum('remindKm', v.remindKm ?? 500))}</div>
        <small class="muted" style="margin-top:-6px">남은 기간이나 거리가 이 기준 안으로 들어오면 ‘곧 할 때’로 표시합니다.</small>` : ''}
      <div class="field"><span>차 사진 (선택)</span>
        <img id="photoPrev" class="photo-preview" alt="" ${photo ? `src="${esc(photo)}"` : 'hidden'}>
        <div class="btn-row"><label class="btn small">사진 선택<input id="photoInput" type="file" accept="image/*" hidden></label>
        <button type="button" class="btn small" id="photoClear" ${photo ? '' : 'hidden'}>사진 빼기</button></div>
        <small>${sync.householdId ? '사진도 가족과 공유됩니다.' : '사진은 이 기기에만 저장됩니다.'}</small></div>`,
    actions: `${v ? '<button type="submit" class="btn danger" value="delete">차 삭제</button><span class="spacer"></span>' : ''}<button type="button" class="btn" data-close>취소</button><button type="submit" class="btn primary" value="save">${v ? '변경 저장' : '차 등록'}</button>`,
    onOpen: (b) => {
      const prev = $('#photoPrev', b), clear = $('#photoClear', b);
      $('#photoInput', b).addEventListener('change', async (e) => {
        const f = e.target.files[0];
        if (!f) return;
        try {
          photo = await resizePhoto(f);
          prev.src = photo;
          prev.hidden = false;
          clear.hidden = false;
        } catch (_) {
          toast('이미지를 읽지 못했습니다.');
        }
      });
      clear.addEventListener('click', () => {
        photo = null;
        prev.hidden = true;
        clear.hidden = true;
      });
    },
    onSubmit: async (fd, which) => {
      if (which === 'delete') {
        const n = ['readings', 'items', 'records', 'fuel', 'trips'].reduce((s, l) => s + ofCar(l, v.id).length, 0);
        confirmBox(
          `“${v.nickname}”${eulReul(v.nickname)} 삭제할까요?`,
          `이 차와 기록 ${n}건이 모두 삭제되고 되돌릴 수 없습니다.${sync.householdId ? ' 가족의 휴대폰에서도 삭제됩니다.' : ''}`,
          '차 삭제',
          async () => {
            state.vehicles = state.vehicles.filter((x) => x.id !== v.id);
            for (const l of ['readings', 'items', 'records', 'fuel', 'trips']) state[l] = state[l].filter((x) => x.carId !== v.id);
            await commit('차를 삭제했습니다.');
          }
        );
        return;
      }
      const nickname = fd.get('nickname').trim();
      const odometer = num(fd.get('odometer'));
      if (!nickname) return '별명을 입력해 주세요.';
      if (odometer == null || Number.isNaN(odometer) || odometer < 0) return '현재 주행거리를 km 단위로 입력해 주세요.';
      const data = { nickname, make: fd.get('make').trim(), model: fd.get('model').trim(), odometer: Math.round(odometer), fuelType: fd.get('fuelType'), photo };
      if (v) {
        const d = num(fd.get('remindDays')), k = num(fd.get('remindKm'));
        if (d == null || Number.isNaN(d) || d < 0 || k == null || Number.isNaN(k) || k < 0) return '알림 기준은 0 이상의 숫자로 입력해 주세요.';
        Object.assign(v, data, { remindDays: Math.round(d), remindKm: Math.round(k) });
        await commit('차 정보를 저장했습니다.');
      } else {
        const nid = uid();
        state.vehicles.push({ id: nid, ...data, remindDays: 30, remindKm: 500, createdAt: new Date().toISOString() });
        state.readings.push({ id: uid(), carId: nid, date: today(), odometer: data.odometer, note: '등록 시 주행거리', by: me() });
        state.prefs.currentCarId = nid;
        tab = 'home';
        await commit(`“${nickname}”${eulReul(nickname)} 등록했습니다. 이제 정비 항목을 추가해 보세요.`);
      }
    },
  });
}

/* ───────────── 양식: 주행거리 ───────────── */
function formReading(id) {
  const r = id ? state.readings.find((x) => x.id === id) : null;
  const cur = currentKm();
  openModal({
    title: r ? '주행거리 기록 고치기' : '주행거리 기록',
    desc: r ? '' : '몇 주에 한 번 기록하면 평균 주행과 정비 예상 시기가 정확해집니다.',
    body: `${r ? '' : carNote()}<div class="grid2">${field('날짜', inputDate('date', r?.date))}${field('주행거리 (km)', inputNum('odometer', r?.odometer ?? '', fmtKm(cur)), r ? '' : `현재 ${fmtKm(cur)} km`)}</div>
      ${field('메모 (선택)', inputText('note', r?.note, '출퇴근 주간 후'))}`,
    actions: editActions(!!r),
    onSubmit: async (fd, which) => {
      if (which === 'delete') return actions['del-reading'](r.id);
      const date = fd.get('date');
      const km = num(fd.get('odometer'));
      if (!date) return '기록한 날짜를 선택해 주세요.';
      if (km == null || Number.isNaN(km) || km < 0) return '주행거리를 km 단위로 입력해 주세요.';
      const bad = checkOdometer(date, Math.round(km), r?.id);
      if (bad) return bad;
      const data = { date, odometer: Math.round(km), note: fd.get('note').trim() || null };
      if (r) {
        Object.assign(r, data);
        await commit('주행거리 기록을 고쳤습니다.');
      } else {
        state.readings.push({ id: uid(), carId: carId(), ...data, by: me() });
        await commit(`주행거리를 저장했습니다: ${fmtKm(km)} km.`);
      }
    },
  });
}

/* ───────────── 양식: 정비 항목 ───────────── */
// type: cycle = 주행거리·기간 주기, due = 정해진 만기일(보험·세금·검사)
const PRESETS = [
  { name: '엔진오일 & 필터', km: 10000, mo: 12, hint: '시내 위주·짧은 거리 주행이 많으면 7,500km도 권장됩니다.' },
  { name: '타이어 위치 교환', km: 10000, mo: null },
  { name: '에어컨 필터', km: 10000, mo: 6 },
  { name: '에어클리너', km: 15000, mo: 12 },
  { name: '브레이크 오일', km: 40000, mo: 24 },
  { name: '냉각수', km: 40000, mo: 24, hint: '장수명 냉각수는 처음 10년/20만km. 차량 설명서를 확인하세요.' },
  { name: '와이퍼', km: null, mo: 12 },
  { name: '배터리', km: null, mo: 36 },
  { name: '타이어 교체', km: 50000, mo: 60 },
  { name: '미션오일', km: 60000, mo: null },
  { name: '정기검사', type: 'due', mo: 24, hint: '자동차등록증이나 검사 안내문의 ‘검사 유효기간 만료일’을 넣으세요. 만료일 앞뒤 31일 안에 받으면 다음 만료일은 기존 만료일 + 2년입니다.' },
  { name: '자동차보험', type: 'due', mo: 12, hint: '보험 증권의 만기일을 넣으세요.' },
  { name: '자동차세', type: 'due', mo: 6, hint: '6월·12월에 냅니다. 1월에 1년치를 미리 내면(연납) 할인됩니다.' },
];
function formItem(id) {
  const it = id ? state.items.find((x) => x.id === id) : null;
  const used = new Set(ofCar('items').map((x) => x.name));
  let type = it?.dueDate ? 'due' : 'cycle';
  const cur = currentKm();
  openModal({
    title: it ? '정비 항목 수정' : '정비 항목 추가',
    desc: '',
    body: `${it ? '' : carNote()}
      ${!it ? `<div class="chips-pick">${PRESETS.filter((p) => !used.has(p.name)).map((p) => `<button type="button" class="chip" data-preset="${esc(p.name)}">${esc(p.name)}</button>`).join('')}</div>` : ''}
      ${field('항목 이름 *', inputText('name', it?.name, '엔진오일 & 필터', 'maxlength="40"'))}
      <div class="seg" role="group" aria-label="알림 방식">
        <button type="button" class="chip" data-type="cycle">주행거리·기간마다</button>
        <button type="button" class="chip" data-type="due">정해진 만기일</button>
      </div>
      <div class="small muted" id="presetHint"></div>
      <div id="cycleBox" class="stack">
        <div class="grid2">${field('주기 (km)', inputNum('intervalKm', it?.intervalKm ?? '', '예: 10,000'), '기간만 관리하면 비워 두세요')}
        ${field('주기 (개월)', inputNum('intervalMonths', it?.dueDate ? '' : it?.intervalMonths ?? '', '예: 12'), '먼저 닿는 쪽으로 알려 드립니다')}</div>
        <div class="grid2">${field('마지막 정비 주행거리', inputNum('lastKm', it?.lastKm ?? '', fmtKm(cur)), `현재 ${fmtKm(cur)} km`)}
        ${field('마지막 정비 날짜', `<input name="lastDate" type="date" value="${esc(it?.lastDate ?? '')}" max="${today()}">`)}</div>
        <div class="small muted">마지막으로 한 때를 모르면 비워 두세요. 다음에 ‘완료’를 기록하면 그때부터 셉니다.</div>
      </div>
      <div id="dueBox" class="stack">
        <div class="grid2">${field('다음 만기일 *', `<input name="dueDate" type="date" value="${esc(it?.dueDate ?? '')}">`)}
        ${field('반복 (개월)', inputNum('dueMonths', it?.dueDate ? it?.intervalMonths ?? '' : '', '예: 12'), '완료하면 이만큼 뒤로 넘어갑니다')}</div>
      </div>
      ${field('메모 (선택)', inputText('note', it?.note, '5W-30, 동네 정비소'))}`,
    actions: `${it ? '<button type="submit" class="btn danger" value="delete">항목 삭제</button><span class="spacer"></span>' : ''}<button type="button" class="btn" data-close>취소</button><button type="submit" class="btn primary" value="save">항목 저장</button>`,
    onOpen: (b) => {
      const f = modalForm.elements;
      const hint = $('#presetHint', b);
      const setType = (t) => {
        type = t;
        $('#cycleBox', b).hidden = t !== 'cycle';
        $('#dueBox', b).hidden = t !== 'due';
        b.querySelectorAll('[data-type]').forEach((c) => {
          c.classList.toggle('on', c.dataset.type === t);
          c.setAttribute('aria-pressed', c.dataset.type === t);
        });
      };
      setType(type);
      b.querySelectorAll('[data-type]').forEach((c) => c.addEventListener('click', () => setType(c.dataset.type)));
      b.querySelectorAll('[data-preset]').forEach((chip) =>
        chip.addEventListener('click', () => {
          const p = PRESETS.find((x) => x.name === chip.dataset.preset);
          f.name.value = p.name;
          setType(p.type || 'cycle');
          if (p.type === 'due') {
            f.dueMonths.value = p.mo ?? '';
            f.dueDate.focus();
          } else {
            f.intervalKm.value = p.km ?? '';
            f.intervalMonths.value = p.mo ?? '';
          }
          // 마지막 정비일은 일부러 비워 둡니다(오늘로 채우면 기한이 지난 항목도 ‘정상’으로 보이기 때문).
          hint.textContent = p.hint || '';
          b.querySelectorAll('[data-preset]').forEach((c) => c.classList.toggle('on', c === chip));
        })
      );
    },
    onSubmit: async (fd, which) => {
      if (which === 'delete') {
        confirmBox(`“${it.name}”${eulReul(it.name)} 삭제할까요?`, '일정에서 사라집니다. 이 항목의 정비 이력은 그대로 남습니다.', '항목 삭제', async () => {
          state.items = state.items.filter((x) => x.id !== it.id);
          await commit('정비 항목을 삭제했습니다.');
        });
        return;
      }
      const name = fd.get('name').trim();
      if (!name) return '항목 이름을 입력해 주세요.';
      let data;
      if (type === 'due') {
        const dueDate = fd.get('dueDate') || null;
        const months = num(fd.get('dueMonths'));
        if (!dueDate) return '다음 만기일을 선택해 주세요.';
        if (Number.isNaN(months) || (months != null && months < 0)) return '반복 개월은 숫자로 입력해 주세요.';
        data = { name, dueDate, intervalMonths: months > 0 ? Math.round(months) : null, intervalKm: null, lastKm: it?.lastKm ?? null, lastDate: it?.lastDate ?? null };
      } else {
        const intervalKm = num(fd.get('intervalKm'));
        const intervalMonths = num(fd.get('intervalMonths'));
        const lastKm = num(fd.get('lastKm'));
        const lastDate = fd.get('lastDate') || null;
        if ([intervalKm, intervalMonths, lastKm].some((x) => Number.isNaN(x))) return '숫자만 입력해 주세요.';
        if (!(intervalKm > 0) && !(intervalMonths > 0)) return 'km 주기, 개월 주기 중 하나 이상을 입력해 주세요.';
        if (lastKm != null && lastKm < 0) return '마지막 정비 주행거리는 0보다 작을 수 없습니다.';
        data = {
          name,
          dueDate: null,
          intervalKm: intervalKm > 0 ? Math.round(intervalKm) : null,
          intervalMonths: intervalMonths > 0 ? Math.round(intervalMonths) : null,
          lastKm: lastKm != null ? Math.round(lastKm) : null,
          lastDate,
        };
      }
      data.note = fd.get('note').trim() || null;
      if (it) {
        Object.assign(it, data);
        await commit('정비 항목을 저장했습니다.');
      } else {
        state.items.push({ id: uid(), carId: carId(), ...data });
        await commit('정비 항목을 추가했습니다.');
      }
    },
  });
}

/* ───────────── 양식: 정비 완료 기록 ───────────── */
// 정비 기록을 고치거나 지운 뒤, 그 항목의 ‘마지막 정비’를 기록에 맞춰 다시 정합니다.
// before = 고치기 전 기록. 항목의 마지막 정비가 그 기록이었다면 남은 기록 중 가장 최근 것으로 되돌립니다.
function rollItem(itemId, before = null) {
  const item = state.items.find((x) => x.id === itemId);
  if (!item) return;
  if (item.dueDate) {
    if (before && before.dueSet && item.dueDate === before.dueSet && before.prevDueDate) item.dueDate = before.prevDueDate;
    return;
  }
  const recs = state.records.filter((r) => r.itemId === itemId && r.odometer != null).sort(byDateKm);
  const latest = recs[recs.length - 1];
  const wasCurrent = before && item.lastDate === before.date && item.lastKm === before.odometer;
  if (wasCurrent) {
    // 남은 기록 중 가장 최근 것과, 이 기록 전에 있던 값 중 더 나중 것으로 되돌림
    const prev = before.prevLastDate || before.prevLastKm != null ? { date: before.prevLastDate, odometer: before.prevLastKm } : null;
    const pick = latest && (!prev || !prev.date || latest.date >= prev.date) ? latest : prev;
    if (pick) Object.assign(item, { lastDate: pick.date, lastKm: pick.odometer });
  } else if (latest && (!item.lastDate || latest.date >= item.lastDate)) {
    Object.assign(item, { lastDate: latest.date, lastKm: latest.odometer });
  }
}
function formRecord(itemId, id) {
  const rec = id ? state.records.find((x) => x.id === id) : null;
  const items = ofCar('items');
  const selId = rec ? rec.itemId : itemId;
  openModal({
    title: rec ? '정비 기록 고치기' : '정비 완료 기록',
    desc: rec ? '' : '정비 항목을 고르면 그 항목의 주기가 새로 시작됩니다.',
    body: `${rec ? '' : carNote()}
      ${field('정비 항목', `<select name="itemId"><option value="">기타 / 단발성 작업</option>${items
        .map((i) => `<option value="${esc(i.id)}" ${i.id === selId ? 'selected' : ''}>${esc(i.name)}</option>`)
        .join('')}</select>`)}
      <div id="nameWrap">${field('작업 내용', inputText('name', rec && !rec.itemId ? rec.name : '', '와이퍼 블레이드', 'maxlength="40"'))}</div>
      <div class="grid2">${field('날짜', inputDate('date', rec?.date))}<div id="kmWrap">${field('주행거리 (km)', inputNum('odometer', rec ? rec.odometer ?? '' : currentKm()))}</div></div>
      <div class="small" id="dueNext" style="color:var(--accent);font-weight:600"></div>
      ${field('비용 (원, 선택)', inputNum('cost', rec?.cost ?? '', '예: 65,000'))}
      ${field('메모 (선택)', inputText('note', rec?.note, '영수증은 글로브박스에'))}`,
    actions: editActions(!!rec),
    onOpen: (b) => {
      const sel = modalForm.elements.itemId;
      const wrap = $('#nameWrap', b);
      const kmWrap = $('#kmWrap', b), dueNext = $('#dueNext', b);
      const syncName = () => {
        wrap.hidden = !!sel.value;
        const it = state.items.find((x) => x.id === sel.value);
        const dueType = !!(it && it.dueDate);
        // 보험·세금·검사처럼 날짜만 중요한 항목은 주행거리를 묻지 않고, 다음 만기일을 미리 보여 줌
        kmWrap.hidden = dueType;
        if (!rec) $('#modalTitle').textContent = dueType ? `${it.name} 완료 기록` : '정비 완료 기록';
        if (dueType) {
          const d = modalForm.elements.date.value || today();
          const cur = rec && rec.itemId === it.id && rec.dueSet && it.dueDate === rec.dueSet ? rec.prevDueDate || it.dueDate : it.dueDate;
          const next = nextDue({ ...it, dueDate: cur }, d);
          dueNext.textContent = next && next > cur ? `다음 만기: ${fmtD(next)} (지금 ${fmtD(cur)})` : `만기일은 ${fmtD(cur)} 그대로입니다 (이 날짜는 지난 주기의 기록입니다).`;
        } else dueNext.textContent = '';
      };
      sel.addEventListener('change', syncName);
      modalForm.elements.date.addEventListener('change', syncName);
      syncName();
    },
    onSubmit: async (fd, which) => {
      if (which === 'delete') return actions['del-record'](rec.id);
      const iid = fd.get('itemId') || null;
      const item = iid ? state.items.find((x) => x.id === iid) : null;
      const name = item ? item.name : fd.get('name').trim();
      const date = fd.get('date');
      const dueType = !!(item && item.dueDate);
      const km = dueType ? null : num(fd.get('odometer'));
      const cost = num(fd.get('cost'));
      if (!name) return '정비 항목을 고르거나 작업 내용을 입력해 주세요.';
      if (!date) return '날짜를 선택해 주세요.';
      if (!dueType && (km == null || Number.isNaN(km) || km < 0)) return '정비 시점의 주행거리를 입력해 주세요.';
      if (Number.isNaN(cost) || (cost != null && cost < 0)) return '비용은 숫자로 입력해 주세요.';
      if (km != null) {
        const bad = checkOdometer(date, Math.round(km), rec?.id);
        if (bad) return bad;
      }
      const data = { itemId: iid, name, date, odometer: km == null ? null : Math.round(km), cost: cost ? Math.round(cost) : null, note: fd.get('note').trim() || null };
      if (rec) {
        const before = { ...rec };
        Object.assign(rec, data);
        if (before.itemId) rollItem(before.itemId, before);
        if (iid && iid !== before.itemId && item && !item.dueDate) {
          // 다른 항목으로 옮긴 경우: 지울 때 되돌아갈 값도 옮겨 간 항목 기준으로
          rec.prevLastDate = item.lastDate;
          rec.prevLastKm = item.lastKm;
          rollItem(iid);
        }
        if (item && item.dueDate) applyDue(item, rec);
        else Object.assign(rec, { prevDueDate: null, dueSet: null });
        await commit('정비 기록을 고쳤습니다.');
        return;
      }
      const newRec = { id: uid(), carId: carId(), ...data, by: me() };
      state.records.push(newRec);
      let msg = `기록했습니다: ${name}.`;
      if (item && item.dueDate) {
        const next = applyDue(item, newRec);
        msg = next ? `기록했습니다: ${name}. 다음 만기일은 ${fmtD(next)}입니다.` : `기록했습니다: ${name}. 만기일(${fmtD(item.dueDate)})은 그대로입니다.`;
      } else if (item && (!item.lastDate || date >= item.lastDate)) {
        newRec.prevLastDate = item.lastDate;
        newRec.prevLastKm = item.lastKm;
        item.lastDate = date;
        item.lastKm = Math.round(km);
        msg = `기록했습니다: ${name}. 주기를 새로 시작합니다.`;
      }
      await commit(msg);
    },
  });
}

/* ───────────── 양식: 주유 ───────────── */
const normName = (s) => String(s || '').replace(/\s|\(주\)|㈜|주식회사/g, '').toLowerCase();
function findLocalPay(name) {
  const n = normName(name);
  if (n.length < 2) return null;
  return (
    (window.LOCALPAY_STATIONS || []).find((s) => {
      const m = normName(s.name);
      return m === n || (Math.min(m.length, n.length) >= 4 && (m.includes(n) || n.includes(m)));
    }) || null
  );
}
/* ───────────── 카카오맵 (config.js의 kakaoJsKey가 있을 때) ───────────── */
let kakaoPromise = null;
function loadKakao() {
  if (window.kakao && window.kakao.maps && window.kakao.maps.services) return Promise.resolve(window.kakao);
  if (!kakaoPromise) {
    kakaoPromise = new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(CFG.kakaoJsKey)}&libraries=services&autoload=false`;
      const timer = setTimeout(() => reject(new Error('kakao timeout')), 10000);
      sc.onload = () => {
        if (!window.kakao || !window.kakao.maps) return reject(new Error('kakao blocked'));
        window.kakao.maps.load(() => {
          clearTimeout(timer);
          resolve(window.kakao);
        });
      };
      sc.onerror = () => {
        clearTimeout(timer);
        reject(new Error('kakao load'));
      };
      document.head.appendChild(sc);
    }).catch((err) => {
      kakaoPromise = null; // 다음에 다시 시도(인터넷이 돌아왔을 때 등)
      throw err;
    });
  }
  return kakaoPromise;
}
// 반경 안 주유소(카테고리 OL7), 가까운 순, 최대 45곳
function kakaoStations(kakao, lat, lng, radius = NEAR_RADIUS) {
  return new Promise((resolve, reject) => {
    const ps = new kakao.maps.services.Places();
    const S = kakao.maps.services.Status;
    const out = [];
    const timer = setTimeout(() => reject(new Error('kakao search timeout')), 12000);
    ps.categorySearch(
      'OL7',
      (data, status, page) => {
        if (status === S.ERROR) {
          clearTimeout(timer);
          return reject(new Error('kakao search'));
        }
        if (status === S.OK)
          for (const d of data) out.push({ name: d.place_name, km: Number(d.distance) / 1000, lat: Number(d.y), lng: Number(d.x), addr: d.road_address_name || d.address_name });
        if (status === S.OK && page && page.hasNextPage && page.current < 3) page.nextPage();
        else {
          clearTimeout(timer);
          resolve(out.sort((a, b) => a.km - b.km));
        }
      },
      { location: new kakao.maps.LatLng(lat, lng), radius, sort: kakao.maps.services.SortBy.DISTANCE }
    );
  });
}
function drawKakaoMap(kakao, box, lat, lng, rows, onPick, here = true) {
  box.innerHTML = '';
  const me = new kakao.maps.LatLng(lat, lng);
  const map = new kakao.maps.Map(box, { center: me, level: 5 });
  map.setZoomable(true);
  new kakao.maps.CustomOverlay({ position: me, content: here ? '<div class="me-dot" title="내 위치"></div>' : '<div class="me-dot at" title="찾은 곳"></div>', zIndex: here ? 101 : 1 }).setMap(map);
  const bounds = new kakao.maps.LatLngBounds();
  bounds.extend(me);
  rows.slice(0, 80).forEach((r, i) => {
    const pos = new kakao.maps.LatLng(r.lat, r.lng);
    if (i < 8) bounds.extend(pos); // 가까운 곳 위주로 화면에 담기
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'map-pin' + (findLocalPay(r.name) ? ' lp' : '');
    el.textContent = r.name.replace(/주유소$/, '').slice(0, 10) + (r.price ? ` ${fmtKm(r.price)}` : '');
    el.title = `${r.name} · ${fmt1(r.km)} km${r.addr ? ' · ' + r.addr : ''}`;
    el.addEventListener('click', () => onPick(r));
    new kakao.maps.CustomOverlay({ position: pos, content: el, yAnchor: 1, zIndex: 100 - i }).setMap(map);
  });
  // 대화상자 안에서 처음 보일 때 크기를 다시 계산
  requestAnimationFrame(() => {
    map.relayout();
    map.setBounds(bounds, 30, 30, 30, 30);
  });
}

/* ───────────── 오늘 주유소 가격 (오피넷, Supabase 함수 'opinet'을 거쳐서) ───────────── */
// 로그인한 상태(가족 공유)에서만 씁니다. 함수가 없거나 실패하면 null → 가격 없이 표시
async function opinetPrices(lat, lng, radius = NEAR_RADIUS) {
  if (!configOk() || !session) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(apiBase() + '/functions/v1/opinet', {
      method: 'POST',
      headers: { apikey: CFG.supabaseAnonKey, Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat, lng, fuel: car()?.fuelType || '휘발유', radius }),
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j.stations) ? j.stations.filter((s) => s && s.price > 0 && Number.isFinite(s.lat) && Number.isFinite(s.lng)) : null;
  } finally {
    clearTimeout(timer);
  }
}
// 지도(카카오·OSM)의 주유소와 오피넷 주유소를 위치(150m 안)나 이름으로 짝지어 가격을 붙입니다.
function attachPrices(rows, ops) {
  if (!ops || !ops.length) return rows;
  const core = (n) => normName(n).replace(/(sk에너지|sk|gs칼텍스|gs|hd현대오일뱅크|현대오일뱅크|s-oil|에쓰오일|오일뱅크|알뜰|셀프|주유소|직영|\(주\)|㈜)/g, '');
  const used = new Set();
  for (const r of rows) {
    if (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) continue;
    let best = null, bestM = Infinity;
    for (const o of ops) {
      if (used.has(o.id)) continue;
      const m = haversineKm(r, o) * 1000;
      const nameHit = core(r.name) && core(r.name) === core(o.name);
      const score = nameHit ? m / 4 : m; // 이름이 같으면 조금 멀어도 같은 곳으로 봄
      if ((m <= 150 || (nameHit && m <= 600)) && score < bestM) {
        best = o;
        bestM = score;
      }
    }
    if (best) {
      used.add(best.id);
      r.price = best.price;
      r.opId = best.id;
      if (!r.brand) r.brand = best.brand;
    }
  }
  return rows;
}
// 내 주유소: 오피넷 주유소 번호로 연료별 오늘 가격 { 번호: { prices: {B027:…}, at } }
async function opinetDetail(ids) {
  if (!configOk() || !session || !ids.length) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(apiBase() + '/functions/v1/opinet', {
      method: 'POST',
      headers: { apikey: CFG.supabaseAnonKey, Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!Array.isArray(j.stations)) return null;
    return Object.fromEntries(j.stations.filter((s) => s && s.id && s.prices).map((s) => [s.id, s]));
  } finally {
    clearTimeout(timer);
  }
}

// 주변 주유소 찾기 (주유 기록 양식과 '주변 주유소' 화면이 함께 씀)
// 카카오맵 키가 있으면 카카오 장소 검색, 없거나 실패하면 공개 지도(OpenStreetMap). 오늘 가격은 오피넷(로그인 시)
const NEAR_RADIUS = 3000; // 기본 반경 3km, '더 넓게'는 5km (오피넷 최대 5km)
const WIDE_RADIUS = 5000;
async function lookupNearby(lat, lng, radius = NEAR_RADIUS) {
  const pricesP = opinetPrices(lat, lng, radius).catch((err) => (console.warn('opinet', err), null));
  let rows = null, kakao = null, label = '', lookErr = null;
  if (CFG.kakaoJsKey) {
    try {
      kakao = await loadKakao();
      // LPG 차는 충전소만, 그 밖의 차는 LPG 충전소를 뺌
      const isLpg = (r) => /LPG|엘피지|가스충전|충전소/i.test(r.name);
      rows = (await kakaoStations(kakao, lat, lng, radius)).filter((r) => (car()?.fuelType === 'LPG' ? isLpg(r) : !isLpg(r)));
      label = '지도의 핀이나 아래 목록에서 고르세요';
    } catch (err) {
      console.warn('kakao', err);
      kakao = null;
    }
  }
  if (!rows) {
    try {
      rows = await nearbyStations(lat, lng, radius);
      label = '공개 지도(OpenStreetMap) 기준';
    } catch (err) {
      rows = [];
      lookErr = err;
    }
  }
  const ops = await pricesP;
  attachPrices(rows, ops);
  // 지도에 없는 주유소도 오피넷(전국 주유소 공식 목록)에 있으면 넣음
  const have = new Set(rows.map((r) => r.opId).filter(Boolean));
  for (const o of ops || []) {
    if (have.has(o.id)) continue;
    rows.push({ name: o.name, km: haversineKm({ lat, lng }, o), lat: o.lat, lng: o.lng, price: o.price, opId: o.id, brand: o.brand, fromOpinet: true });
  }
  rows.sort((x, y) => x.km - y.km);
  if (!rows.length) {
    if (lookErr) throw lookErr;
    return { rows, kakao: null, radius, empty: `${radius / 1000}km 안에서 주유소를 찾지 못했습니다.` };
  }
  return { rows, kakao, radius, label };
}
// 주유소 이름으로 오피넷 목록에서 찾기. 오피넷에는 상호 검색이 없어서
// 검색어의 지역(예: '천안 진우11'의 '천안'), 현재 위치, 내 주유소 둘레 5km 목록에서 이름을 맞춰 봅니다.
async function opinetByName(q) {
  if (!configOk() || !session) return [];
  const bare = (x) => normName(x).replace(/주유소|충전소/g, '');
  const words = q.trim().split(/\s+/);
  const terms = [bare(q), ...(words.length > 1 ? [bare(words.slice(1).join(''))] : [])].filter((t) => t.length >= 2);
  if (!terms.length) return [];
  const limit = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(res, ms, null))]).catch(() => null);
  const place = async () => {
    if (words.length < 2 || !CFG.kakaoJsKey) return null;
    const kakao = await loadKakao();
    return new Promise((res) =>
      new kakao.maps.services.Geocoder().addressSearch(words[0], (d, st) => res(st === kakao.maps.services.Status.OK && d.length ? [Number(d[0].y), Number(d[0].x)] : null))
    );
  };
  const [pl, me] = await Promise.all([limit(place(), 6000), limit(hereNow(), 8000)]);
  const centers = [];
  for (const c of [pl, me, ...favList().map((f) => [f.lat, f.lng])]) {
    if (!c || centers.length >= 3) continue;
    const p = { lat: c[0], lng: c[1] };
    if (!centers.some((x) => haversineKm(x, p) < 2)) centers.push(p);
  }
  const lists = await Promise.all(centers.map((c) => opinetPrices(c.lat, c.lng, WIDE_RADIUS).catch(() => null)));
  const hits = new Map();
  for (const o of lists.flat()) {
    if (!o || hits.has(o.id)) continue;
    const n = bare(o.name);
    const rank = terms.some((t) => n === t) ? 0 : terms.some((t) => n.includes(t)) ? 1 : -1;
    if (rank >= 0) hits.set(o.id, { id: o.id, name: o.name, lat: o.lat, lng: o.lng, price: o.price, opId: o.id, brand: o.brand, rank });
  }
  return [...hits.values()].sort((a, b) => a.rank - b.rank);
}
// 지역·주소·장소 이름 → 좌표 (카카오 주소 검색, 안 되면 장소 검색)
async function findPlace(q) {
  if (!CFG.kakaoJsKey) throw new Error('지역 검색은 카카오맵 키가 있어야 쓸 수 있습니다.');
  const kakao = await loadKakao();
  const S = kakao.maps.services.Status;
  const ask = (fn) => new Promise((res) => fn((d, st) => res(st === S.OK && d.length ? d[0] : null)));
  const ad = await ask((cb) => new kakao.maps.services.Geocoder().addressSearch(q, cb));
  if (ad) return { lat: Number(ad.y), lng: Number(ad.x), name: ad.address_name };
  // 주유소 이름이면 오피넷 목록을 먼저 봄 (카카오 지도에 없는 주유소도 있고, 비슷한 이름의 먼 곳이 나오기도 해서)
  const asStation = async () => {
    const o = (await opinetByName(q))[0];
    return o ? { lat: o.lat, lng: o.lng, name: o.name } : null;
  };
  const stationLike = /주유소|충전소/.test(q);
  const op = stationLike ? await asStation() : null;
  if (op) return op;
  const pl = await ask((cb) => new kakao.maps.services.Places().keywordSearch(q, cb));
  if (pl) return { lat: Number(pl.y), lng: Number(pl.x), name: pl.place_name };
  const op2 = stationLike ? null : await asStation();
  if (op2) return op2;
  throw new Error(`'${q}'을(를) 찾지 못했습니다. 동네 이름(예: 천안 쌍용동)이나 도로명 주소로 다시 찾아 보세요.${session ? '' : ' 가족 공유에 로그인하면 오피넷 주유소 이름으로도 찾습니다.'}`);
}
// 검색칸에서 Enter를 눌러도 양식이 저장되지 않게 하고 검색만 실행
function bindPlaceSearch(input, btn, run) {
  const go = () => {
    const q = input.value.trim();
    if (q) run(q);
    else input.focus();
  };
  btn.addEventListener('click', go);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      go();
    }
  });
}
function hereNow() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('이 브라우저는 위치 기능을 지원하지 않습니다.'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve([pos.coords.latitude, pos.coords.longitude]),
      (err) => reject(new Error(err.code === err.PERMISSION_DENIED ? '위치 권한이 꺼져 있어 주변 주유소를 찾을 수 없습니다.' : '현재 위치를 확인하지 못했습니다.')),
      { enableHighAccuracy: true, timeout: 15000 }
    );
  });
}

/* ───────────── 내 주유소 (자주 가는 주유소 등록 · 오늘 가격 · 길안내) ───────────── */
const PROD = { 휘발유: 'B027', 하이브리드: 'B027', 경유: 'D047', 고급휘발유: 'B034', LPG: 'K015' };
const MAX_FAV = 12;
const favList = () => [...state.stations].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ko'));
// 이미 등록한 주유소인지: 오피넷 번호가 같거나, 이름이 같고 300m 안
function favOf(r) {
  return state.stations.find(
    (s) => (r.opId && s.opId === r.opId) || (normName(s.name) === normName(r.name) && (!Number.isFinite(r.lat) || haversineKm(s, r) < 0.3))
  );
}
async function toggleFav(r) {
  const hit = favOf(r);
  if (hit) {
    state.stations = state.stations.filter((s) => s.id !== hit.id);
    await commit(`‘${hit.name}’${eulReul(hit.name)} 내 주유소에서 뺐습니다.`);
    return false;
  }
  if (!Number.isFinite(r.lat)) return toast('위치를 알 수 없는 주유소는 등록할 수 없습니다.'), false;
  if (state.stations.length >= MAX_FAV) return toast(`내 주유소는 ${MAX_FAV}곳까지 등록할 수 있습니다.`), false;
  const order = state.stations.reduce((m, s) => Math.max(m, s.order + 1), 0);
  state.stations.push(NORM.station({ name: r.name, lat: r.lat, lng: r.lng, opId: r.opId, addr: r.addr, brand: r.brand, order, by: me() }));
  favPrices.at = 0;
  await commit(`‘${r.name}’${eulReul(r.name)} 내 주유소에 등록했습니다.`);
  return true;
}

// 오늘 가격은 30분 동안 기억해 두고 다시 묻지 않습니다(화면을 다시 그릴 때마다 묻지 않도록).
const favPrices = { at: 0, data: {}, busy: false, err: '' };
async function loadFavPrices(force) {
  if (favPrices.busy || !state.stations.length) return;
  if (!force && Date.now() - favPrices.at < 30 * 60000) return;
  if (!configOk() || !session) {
    favPrices.err = 'login';
    return paintFav();
  }
  favPrices.busy = true;
  favPrices.err = '';
  paintFav();
  try {
    // 오피넷 번호를 모르는 주유소는 그 위치 주변 가격 목록에서 찾아 번호를 채워 둡니다(한 번만).
    let fixed = false;
    for (const s of state.stations.filter((x) => !x.opId)) {
      const ops = await opinetPrices(s.lat, s.lng).catch(() => null);
      if (!ops) continue;
      const row = { name: s.name, lat: s.lat, lng: s.lng };
      attachPrices([row], ops);
      if (row.opId && !state.stations.some((x) => x.opId === row.opId)) {
        s.opId = row.opId;
        fixed = true;
      }
    }
    if (fixed) {
      if (sync.householdId) trackChanges();
      await dbPut({ state, sync });
      scheduleSync();
    }
    const ids = state.stations.map((s) => s.opId).filter(Boolean);
    const d = ids.length ? await opinetDetail(ids) : {};
    if (d) {
      favPrices.data = d;
      favPrices.at = Date.now();
    } else favPrices.err = 'fail';
  } catch (err) {
    console.warn('fav prices', err);
    favPrices.err = 'fail';
  } finally {
    favPrices.busy = false;
    paintFav();
  }
}
// 현재 차의 연료 기준 오늘 가격
function favPrice(s) {
  const d = s.opId && favPrices.data[s.opId];
  if (!d) return null;
  return d.prices[PROD[car()?.fuelType] || 'B027'] || null;
}
function favRows() {
  const list = favList().map((s) => ({ s, p: favPrice(s) }));
  // 싼 순서(가격을 모르는 곳은 뒤로), 같으면 등록 순서
  return list.sort((a, b) => (a.p || 1e9) - (b.p || 1e9) || a.s.order - b.s.order);
}
function favPanelBody() {
  const rows = favRows();
  if (!rows.length)
    return empty('자주 가는 주유소를 등록해 두세요', '오늘 가격을 싼 순서로 보여 드리고, 누르면 카카오맵·네이버지도·T맵으로 바로 길안내를 받을 수 있습니다.', '<button class="btn primary" data-action="fav-near">주변에서 찾아 등록</button>');
  const fuel = car()?.fuelType || '휘발유';
  const low = rows.find((r) => r.p)?.p;
  const note =
    favPrices.err === 'login'
      ? '오늘 가격은 가족 공유에 로그인하면 보입니다.'
      : favPrices.busy
        ? '오늘 가격을 불러오는 중…'
        : favPrices.err === 'fail'
          ? '오늘 가격을 불러오지 못했습니다.'
          : favPrices.at
            ? `${fuel} 기준 · ${fmtTime(new Date(favPrices.at).toISOString())} 오피넷${rows.some((r) => !r.p) ? ' · — 는 오피넷에서 찾지 못한 곳' : ''}`
            : '';
  return `<ul class="list fav-list">${rows
    .map(({ s, p }) => {
      const cheap = p && p === low && rows.filter((r) => r.p).length > 1;
      return `<li><div class="grow click-row" role="button" tabindex="0" data-action="fav-open" data-id="${esc(s.id)}" aria-label="${esc(s.name)} 길안내">
        <div class="title">${esc(s.name)} ${cheap ? '<span class="badge accent">가장 쌈</span>' : ''}</div>
        <div class="meta">${esc(s.addr || s.brand || '')}</div></div>
        <div class="right num">${p ? `<b class="price">${fmtKm(p)}원</b>` : '<span class="small muted">—</span>'}</div>
        <button class="btn small nav-go" data-action="fav-open" data-id="${esc(s.id)}">길안내</button></li>`;
    })
    .join('')}</ul><div class="small muted" id="favNote" style="margin-top:6px">${esc(note)}</div>`;
}
function favPanel() {
  return `<section class="panel" id="favPanel">
    <div class="panel-head"><div><h2>내 주유소</h2><div class="sub">오늘 가격 · 누르면 길안내</div></div>
      <div class="btn-row"><button class="btn ghost small" data-action="fav-refresh" aria-label="가격 새로 고침" title="가격 새로 고침">↻</button><button class="btn ghost" data-action="fav-manage">관리</button></div></div>
    <div id="favBody">${favPanelBody()}</div>
  </section>`;
}
// 화면 전체를 다시 그리지 않고 '내 주유소' 칸만 고칩니다.
function paintFav() {
  const box = $('#favBody');
  if (box) box.innerHTML = favPanelBody();
}

// 길안내: 휴대폰에서는 앱을 바로 열고(없으면 웹 지도·앱 설치 화면), PC에서는 웹 지도
const NAV_APPS = { kakao: '카카오맵', naver: '네이버지도', tmap: 'T맵' };
const isAndroid = () => /Android/i.test(navigator.userAgent);
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function navLinks(app, s) {
  const name = s.name, lat = s.lat, lng = s.lng, n = encodeURIComponent(name);
  const appName = encodeURIComponent(location.hostname || 'garage-log');
  if (app === 'kakao')
    return { scheme: `kakaomap://route?ep=${lat},${lng}&by=CAR`, pkg: 'net.daum.android.map', web: `https://map.kakao.com/link/to/${n},${lat},${lng}` };
  if (app === 'naver')
    return {
      scheme: `nmap://navigation?dlat=${lat}&dlng=${lng}&dname=${n}&appname=${appName}`,
      pkg: 'com.nhn.android.nmap',
      web:
        isAndroid() || isIOS()
          ? `https://m.map.naver.com/route.nhn?menu=route&ename=${n}&ex=${lng}&ey=${lat}&pathType=0&showMap=true`
          : `https://map.naver.com/index.nhn?elng=${lng}&elat=${lat}&etext=${n}&menu=route&pathType=0`,
    };
  return {
    scheme: `tmap://route?goalname=${n}&goalx=${lng}&goaly=${lat}`,
    pkg: 'com.skt.tmap.ku',
    web: isIOS() ? 'https://apps.apple.com/kr/app/id431589174' : 'https://play.google.com/store/apps/details?id=com.skt.tmap.ku',
  };
}
function startNav(app, s) {
  const L = navLinks(app, s);
  if (state.prefs.navApp !== app) {
    state.prefs.navApp = app;
    dbPut({ state }).catch(() => {});
  }
  if (isAndroid()) {
    // 안드로이드: 앱이 없으면 자동으로 웹 지도(또는 설치 화면)로
    const rest = L.scheme.replace(/^[a-z]+:\/\//, '');
    const scheme = L.scheme.split(':')[0];
    location.href = `intent://${rest}#Intent;scheme=${scheme};package=${L.pkg};S.browser_fallback_url=${encodeURIComponent(L.web)};end`;
    return;
  }
  if (isIOS()) {
    // 아이폰: 앱을 열어 보고, 1.5초 안에 앱으로 넘어가지 않으면 웹 지도(또는 앱스토어)
    const t = setTimeout(() => {
      if (document.visibilityState === 'visible') location.href = L.web;
    }, 1500);
    document.addEventListener('visibilitychange', () => clearTimeout(t), { once: true });
    location.href = L.scheme;
    return;
  }
  // PC: T맵은 휴대폰 앱만 있어서 카카오맵 웹으로 안내
  if (app === 'tmap') {
    toast('T맵은 휴대폰에서만 열 수 있어 카카오맵 웹으로 엽니다.');
    window.open(navLinks('kakao', s).web, '_blank', 'noopener');
    return;
  }
  window.open(L.web, '_blank', 'noopener');
}
// 주유소 하나: 오늘 가격 + 길안내 앱 고르기 + 등록/빼기
function stationSheet(s, back) {
  const fav = favOf(s);
  const fuel = car()?.fuelType || '휘발유';
  const d = fav?.opId && favPrices.data[fav.opId];
  const p = s.price || (fav && favPrice(fav));
  const others = d
    ? Object.entries({ B027: '휘발유', D047: '경유', B034: '고급휘발유', K015: 'LPG' })
        .filter(([c]) => d.prices[c] && c !== (PROD[fuel] || 'B027'))
        .map(([c, nm]) => `${nm} ${fmtKm(d.prices[c])}원`)
        .join(' · ')
    : '';
  const last = state.prefs.navApp;
  const order = last ? [last, ...Object.keys(NAV_APPS).filter((k) => k !== last)] : Object.keys(NAV_APPS);
  openModal({
    title: s.name,
    desc: [s.addr || d?.addr, s.brand, d?.name && normName(d.name) !== normName(s.name) ? `오피넷 이름: ${d.name}` : ''].filter(Boolean).join(' · '),
    body: `${p ? `<div class="fav-price"><span class="muted small">${esc(fuel)} 오늘</span> <b class="num">${fmtKm(p)}원</b>${others ? `<div class="small muted">${esc(others)}</div>` : ''}</div>` : ''}
      <div class="small muted" style="margin:8px 0 6px">어느 앱으로 길안내를 받을까요?</div>
      <div class="nav-apps">${order
        .map((k) => `<button type="button" class="btn ${k === last ? 'primary' : ''} nav-${k}" data-nav="${k}">${NAV_APPS[k]}</button>`)
        .join('')}</div>
      <p class="small muted" style="margin:8px 0 0">${isAndroid() || isIOS() ? '앱이 없으면 웹 지도나 앱 설치 화면이 열립니다.' : 'PC에서는 웹 지도가 새 창으로 열립니다.'}</p>`,
    actions: `<button type="button" class="btn ${fav ? 'danger' : ''}" id="favToggle">${fav ? '내 주유소에서 빼기' : '☆ 내 주유소에 등록'}</button><span class="spacer"></span><button type="button" class="btn" ${back ? 'id="sheetBack"' : 'data-close'}>${back ? '목록으로' : '닫기'}</button>`,
    onOpen: (b) => {
      b.querySelectorAll('[data-nav]').forEach((btn) => btn.addEventListener('click', () => startNav(btn.dataset.nav, s)));
      $('#favToggle').addEventListener('click', async () => {
        await toggleFav(s);
        if (back) back();
        else modal.close();
      });
      if (back) $('#sheetBack').addEventListener('click', back);
    },
  });
}

// 주변 주유소 화면: 지도 + 오늘 가격 + 등록 · 길안내
let nearState = null;
function formNearby() {
  openModal({
    title: '주변 주유소',
    desc: '오늘 가격을 보고, 주유소를 누르면 길안내를 받거나 내 주유소에 등록할 수 있습니다.',
    body: `<div class="place-q"><input type="search" id="nbQ" placeholder="동네·주소·주유소 이름" aria-label="지역이나 주소로 주유소 찾기" enterkeyhint="search" autocomplete="off"><button type="button" class="btn small" id="nbQBtn">찾기</button><button type="button" class="btn small" id="nbHere">내 위치</button></div>
      <div class="small muted" id="nbMsg">현재 위치를 찾는 중…</div>
      <div class="seg" id="nbSort" role="group" aria-label="정렬" hidden><button type="button" class="chip" data-sort="near">가까운 순</button><button type="button" class="chip" data-sort="price">싼 순</button></div>
      <div class="near-map" id="nbMap" hidden></div>
      <div class="station-list tall" id="nbList"></div>
      <button type="button" class="btn small" id="nbWide" hidden>더 넓게 찾기 (5km)</button>`,
    actions: '<button type="button" class="btn" data-close>닫기</button>',
    onOpen: (b) => {
      const msg = $('#nbMsg', b), wide = $('#nbWide', b);
      const fail = (err) => {
        if (b.isConnected) msg.textContent = err.message === 'lookup' ? '주유소 조회에 응답이 없습니다. 잠시 뒤 다시 시도해 주세요.' : err.message;
      };
      const run = async (lat, lng, radius, where) => {
        msg.textContent = where ? `'${where}' 근처 주유소를 찾는 중…` : '주변 주유소를 찾는 중…';
        $('#nbList', b).innerHTML = '';
        wide.hidden = true;
        const res = await lookupNearby(lat, lng, radius);
        if (!b.isConnected) return;
        if (!res.rows.length) {
          $('#nbMap', b).hidden = true;
          wide.hidden = radius >= WIDE_RADIUS;
          return (msg.textContent = res.empty);
        }
        nearState = { ...res, lat, lng, where, t: Date.now(), order: 'near' };
        drawNearby(b, 'near');
      };
      const here = () => {
        msg.textContent = '현재 위치를 찾는 중…';
        hereNow()
          .then(([lat, lng]) => run(lat, lng, NEAR_RADIUS, ''))
          .catch(fail);
      };
      $('#nbHere', b).addEventListener('click', here);
      wide.addEventListener('click', () => nearState && run(nearState.lat, nearState.lng, WIDE_RADIUS, nearState.where).catch(fail));
      bindPlaceSearch($('#nbQ', b), $('#nbQBtn', b), (q) => {
        msg.textContent = `'${q}' 위치를 찾는 중…`;
        findPlace(q)
          .then((p) => run(p.lat, p.lng, NEAR_RADIUS, p.name))
          .catch(fail);
      });
      if (nearState && Date.now() - nearState.t < 5 * 60000) return drawNearby(b, nearState.order);
      here();
    },
  });
}
function drawNearby(b, order) {
  const st = nearState;
  st.order = order;
  const rows = [...st.rows].sort(order === 'price' ? (x, y) => (x.price || 1e9) - (y.price || 1e9) || x.km - y.km : (x, y) => x.km - y.km);
  const priced = rows.filter((r) => r.price).length;
  $('#nbWide', b).hidden = st.radius >= WIDE_RADIUS;
  $('#nbMsg', b).textContent = `${st.where ? `'${st.where}' 근처` : '주변'} ${st.radius / 1000}km ${rows.length}곳${priced ? ` · 오늘 가격 ${priced}곳` : session ? '' : ' · 오늘 가격은 로그인하면 보입니다'} · ☆ = 내 주유소에 등록`;
  const sortBox = $('#nbSort', b);
  sortBox.hidden = !priced;
  sortBox.querySelectorAll('[data-sort]').forEach((c) => {
    c.classList.toggle('on', c.dataset.sort === order);
    c.setAttribute('aria-pressed', c.dataset.sort === order);
    c.onclick = () => drawNearby(b, c.dataset.sort);
  });
  const reopen = () => formNearby();
  const open = (r) => stationSheet(r, reopen);
  const mapBox = $('#nbMap', b);
  if (st.kakao) {
    mapBox.hidden = false;
    drawKakaoMap(st.kakao, mapBox, st.lat, st.lng, rows, open, !st.where);
  }
  const list = $('#nbList', b);
  list.innerHTML = rows
    .map((r, i) => {
      const on = !!favOf(r);
      return `<div class="st-row"><button type="button" class="st-main" data-i="${i}"><span>${esc(r.name)}</span><span class="muted num">${r.price ? `<b class="price">${fmtKm(r.price)}원</b> · ` : ''}${fmt1(r.km)} km</span></button><button type="button" class="st-star ${on ? 'on' : ''}" data-star="${i}" aria-pressed="${on}" aria-label="${esc(r.name)} 내 주유소 ${on ? '빼기' : '등록'}" title="${on ? '내 주유소에서 빼기' : '내 주유소에 등록'}">${on ? '★' : '☆'}</button></div>`;
    })
    .join('');
  list.querySelectorAll('.st-main').forEach((btn) => btn.addEventListener('click', () => open(rows[Number(btn.dataset.i)])));
  list.querySelectorAll('[data-star]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const top = list.scrollTop;
      await toggleFav(rows[Number(btn.dataset.star)]);
      if (b.isConnected) {
        drawNearby(b, order);
        list.scrollTop = top;
      }
    })
  );
}

// 내 주유소 관리: 순서 바꾸기 · 이름 고치기 · 빼기 · 추가
function formFavManage() {
  const list = favList();
  openModal({
    title: '내 주유소 관리',
    desc: `${list.length}/${MAX_FAV}곳 · 가족 공유를 켜 두면 가족 휴대폰에도 같은 목록이 보입니다.`,
    body: `${
      stationSyncBlocked
        ? '<div class="notice warn small" style="padding:8px 12px">서버 설정이 아직 옛 버전이라 내 주유소가 가족과 공유되지 않습니다. 설정 안내(supabase-setup.sql)를 한 번 다시 실행해 주세요.</div>'
        : ''
    }${
      list.length
        ? `<ul class="list fav-manage">${list
            .map(
              (s, i) => `<li><div class="grow">${inputText('n_' + s.id, s.name, '주유소 이름', `aria-label="${esc(s.name)} 이름" maxlength="60"`)}<div class="meta">${esc(s.addr || '')}${s.opId ? '' : ' · 오늘 가격 연결 전'}</div></div>
              <div class="btn-row"><button type="button" class="btn small" data-mv="${i}" data-d="-1" ${i ? '' : 'disabled'} aria-label="위로">↑</button><button type="button" class="btn small" data-mv="${i}" data-d="1" ${i < list.length - 1 ? '' : 'disabled'} aria-label="아래로">↓</button><button type="button" class="del-btn" data-rm="${esc(s.id)}" aria-label="${esc(s.name)} 빼기" title="빼기">✕</button></div></li>`
            )
            .join('')}</ul>`
        : '<p class="muted">아직 등록한 주유소가 없습니다.</p>'
    }
      <div class="btn-row" style="margin-top:10px"><button type="button" class="btn" id="favAddNear">＋ 주변에서 찾아 등록</button>${CFG.kakaoJsKey ? '<button type="button" class="btn" id="favAddSearch">＋ 이름으로 찾기</button>' : ''}</div>`,
    onOpen: (b) => {
      // 이름 고친 내용을 먼저 반영한 뒤 순서를 바꾸거나 다른 화면으로 갑니다
      const keepNames = () => {
        for (const s of state.stations) {
          const v = modalForm.elements['n_' + s.id]?.value?.trim();
          if (v) s.name = v.slice(0, 60);
        }
      };
      b.querySelectorAll('[data-mv]').forEach((btn) =>
        btn.addEventListener('click', async () => {
          keepNames();
          const arr = favList();
          const i = Number(btn.dataset.mv), j = i + Number(btn.dataset.d);
          [arr[i], arr[j]] = [arr[j], arr[i]];
          arr.forEach((s, k) => (s.order = k));
          await commit();
          formFavManage();
        })
      );
      b.querySelectorAll('[data-rm]').forEach((btn) =>
        btn.addEventListener('click', async () => {
          keepNames();
          const s = state.stations.find((x) => x.id === btn.dataset.rm);
          state.stations = state.stations.filter((x) => x.id !== btn.dataset.rm);
          await commit(s ? `‘${s.name}’${eulReul(s.name)} 뺐습니다.` : '');
          formFavManage();
        })
      );
      $('#favAddNear', b).addEventListener('click', async () => {
        keepNames();
        await commit();
        formNearby();
      });
      $('#favAddSearch', b)?.addEventListener('click', async () => {
        keepNames();
        await commit();
        formFavSearch();
      });
    },
    onSubmit: async () => {
      let changed = false;
      for (const s of state.stations) {
        const v = modalForm.elements['n_' + s.id]?.value?.trim();
        if (v && v !== s.name) {
          s.name = v.slice(0, 60);
          changed = true;
        }
      }
      if (changed) await commit('이름을 고쳤습니다.');
    },
  });
}

// 이름으로 찾기 (카카오 장소 검색, 주유소·충전소만)
function formFavSearch() {
  openModal({
    title: '주유소 이름으로 찾기',
    desc: '예: 천안 GS칼텍스, 불당 SK, 동네 이름 + 주유소',
    body: `<div style="display:flex;gap:6px">${inputText('q', '', '주유소 이름이나 동네', 'style="flex:1" enterkeyhint="search" autocomplete="off" aria-label="검색어"')}<button type="button" class="btn" id="fsGo">찾기</button></div>
      <div class="small muted" id="fsMsg" style="margin-top:6px"></div>
      <div class="station-list tall" id="fsList"></div>`,
    actions: '<button type="button" class="btn" id="fsBack">뒤로</button>',
    onOpen: (b) => {
      const f = modalForm.elements;
      setTimeout(() => f.q.focus(), 50);
      $('#fsBack').addEventListener('click', formFavManage); // 아래 단추줄에 있어 본문(b) 밖
      const go = async () => {
        const q = f.q.value.trim();
        if (!q) return;
        const msg = $('#fsMsg', b), list = $('#fsList', b);
        msg.textContent = '찾는 중…';
        list.innerHTML = '';
        try {
          const opsP = opinetByName(q).catch(() => []);
          const kakao = await loadKakao();
          const found = await new Promise((resolve, reject) => {
            const ps = new kakao.maps.services.Places();
            const timer = setTimeout(() => reject(new Error('timeout')), 12000);
            ps.keywordSearch(
              q,
              (data, status) => {
                clearTimeout(timer);
                if (status === kakao.maps.services.Status.ERROR) return reject(new Error('search'));
                resolve((data || []).map((d) => ({ name: d.place_name, lat: Number(d.y), lng: Number(d.x), addr: d.road_address_name || d.address_name })));
              },
              { category_group_code: 'OL7', size: 15 }
            );
          });
          const ops = await opsP;
          if (!b.isConnected) return;
          attachPrices(found, ops);
          const have = new Set(found.map((r) => r.opId).filter(Boolean));
          const rows = [...ops.filter((o) => !have.has(o.opId)), ...found];
          if (!rows.length) return (msg.textContent = '찾지 못했습니다. 동네 이름을 함께 넣어 보세요.');
          msg.textContent = '☆ 를 누르면 내 주유소에 등록됩니다.';
          const draw = () => {
            list.innerHTML = rows
              .map((r, i) => {
                const on = !!favOf(r);
                return `<div class="st-row"><div class="st-main"><span>${esc(r.name)}</span><span class="muted small">${esc(r.addr || [r.brand, '오피넷'].filter(Boolean).join(' · '))}</span></div><button type="button" class="st-star ${on ? 'on' : ''}" data-star="${i}" aria-pressed="${on}" aria-label="${esc(r.name)} 내 주유소 ${on ? '빼기' : '등록'}">${on ? '★' : '☆'}</button></div>`;
              })
              .join('');
            list.querySelectorAll('[data-star]').forEach((btn) =>
              btn.addEventListener('click', async () => {
                await toggleFav(rows[Number(btn.dataset.star)]);
                if (b.isConnected) draw();
              })
            );
          };
          draw();
        } catch (err) {
          console.warn('kakao search', err);
          if (b.isConnected) msg.textContent = '검색하지 못했습니다. 인터넷 연결을 확인해 주세요.';
        }
      };
      $('#fsGo', b).addEventListener('click', go);
      f.q.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          go();
        }
      });
    },
  });
}

// 공개 지도(OpenStreetMap) Overpass 서버. 첫 서버가 15초 안에 답하지 않으면 예비 서버로 다시 묻습니다.
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
async function nearbyStations(lat, lng, radius = NEAR_RADIUS) {
  const q = `[out:json][timeout:12];nwr["amenity"="fuel"](around:${radius},${lat.toFixed(5)},${lng.toFixed(5)});out center tags 40;`;
  let data = null;
  for (const url of OVERPASS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
        signal: ctrl.signal,
      });
      if (res.ok) {
        data = await res.json();
        break;
      }
    } catch (_) {
      /* 다음 서버 시도 */
    } finally {
      clearTimeout(timer);
    }
  }
  if (!data) throw new Error('lookup');
  return data.elements
    .map((e) => {
      const p = e.type === 'node' ? { lat: e.lat, lng: e.lon } : { lat: e.center?.lat, lng: e.center?.lon };
      const t = e.tags || {};
      return { name: t['name:ko'] || t.name || t.brand || '', km: p.lat ? haversineKm({ lat, lng }, p) : 99, lat: p.lat, lng: p.lng };
    })
    .filter((r) => r.name) // 지도에 이름이 없는 주유소는 고를 수 없으니 뺍니다
    .sort((a, b) => a.km - b.km);
}
// 같은 연료를 쓰는 차(가족 차 포함)로 이 주유소에서 마지막으로 넣은 단가
function stationPrice(name, exceptId) {
  const key = normName(name);
  if (!key) return null;
  const ft = car()?.fuelType;
  const fuelOf = new Map(state.vehicles.map((v) => [v.id, v.fuelType]));
  const hit = state.fuel
    .filter((x) => x.id !== exceptId && x.pricePerLiter > 0 && normName(x.station) === key && fuelOf.get(x.carId) === ft)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0];
  return hit ? { price: hit.pricePerLiter, date: hit.date } : null;
}
function pastStations() {
  const seen = new Map();
  [...state.fuel].sort((a, b) => (a.date < b.date ? 1 : -1)).forEach((x) => {
    const s = (x.station || '').trim();
    if (s && !seen.has(normName(s))) seen.set(normName(s), s);
  });
  return [...seen.values()].slice(0, 40);
}

function formFuel(id) {
  const fr = id ? state.fuel.find((x) => x.id === id) : null;
  const fs = fuelStats();
  let mode = fr ? (fr.amount ? 'amount' : 'liters') : state.prefs.fuelMode === 'liters' ? 'liters' : 'amount';
  const odoField = field('계기판 주행거리 (km) *', inputNum('odometer', fr?.odometer ?? '', '계기판 숫자').replace('<input ', '<input enterkeyhint="next" '), `지난번 ${fmtKm(currentKm())} km`);
  openModal({
    title: fr ? '주유 기록 고치기' : '주유 기록',
    desc: '',
    body: `${fr ? '' : carNote()}
      <div class="seg" role="group" aria-label="입력 방식">
        <button type="button" class="chip" data-mode="amount">금액으로 (예: 5만원)</button>
        <button type="button" class="chip" data-mode="liters">리터로</button>
      </div>
      <div class="grid2">${field('날짜', inputDate('date', fr?.date))}${odoField}</div>
      <div class="field"><span>주유소 (선택)</span>
        <div style="display:flex;gap:6px">${inputText('station', fr?.station, 'GS칼텍스 천안점', 'style="flex:1" aria-label="주유소 이름" list="stationOpts" autocomplete="off"')}<button type="button" class="btn small" id="nearBtn">주변 찾기</button></div>
        <datalist id="stationOpts">${pastStations().map((s) => `<option value="${esc(s)}"></option>`).join('')}</datalist>
        ${state.stations.length ? `<div class="chips fav-chips" aria-label="내 주유소">${favList().map((s) => `<button type="button" class="chip" data-fav="${esc(s.id)}">★ ${esc(s.name)}</button>`).join('')}</div>` : ''}
        <div class="place-q"><input type="search" id="nearQ" placeholder="동네·주소·주유소 이름" aria-label="지역이나 주소로 주유소 찾기" enterkeyhint="search" autocomplete="off"><button type="button" class="btn small" id="nearQBtn">찾기</button></div>
        <div class="small muted" id="nearMsg"></div>
        <div class="seg" id="nearSort" role="group" aria-label="정렬" hidden><button type="button" class="chip" data-sort="near">가까운 순</button><button type="button" class="chip" data-sort="price">싼 순</button></div>
        <div class="near-map" id="nearMap" hidden></div>
        <div class="station-list" id="nearList"></div>
        <button type="button" class="btn small" id="nearWide" hidden>더 넓게 찾기 (5km)</button>
      </div>
      <div class="grid2">
        <div id="litersWrap">${field('주유량 (L) *', inputNum('liters', fr && !fr.amount ? fr.liters : '', '예: 40.5', 'decimal').replace('<input ', '<input enterkeyhint="next" '))}</div>
        <div id="amountWrap">${field('결제 금액 (원) *', inputNum('amount', fr?.amount ?? '', '예: 50,000').replace('<input ', '<input enterkeyhint="next" '))}</div>
        ${field('리터당 단가 (원)<span id="priceReq"> *</span>', inputNum('pricePerLiter', fr ? fr.pricePerLiter ?? '' : fs.lastPrice ?? '', '예: 1,650'))}
      </div>
      <div class="small muted" id="priceHint"></div>
      <div class="fuel-calc num" id="fuelTotal"></div>
      <div><label class="check"><input type="checkbox" name="fullTank" ${!fr || fr.fullTank ? 'checked' : ''}> 가득 주유</label><div class="small muted">연비는 가득 주유와 가득 주유 사이에서 계산합니다.</div></div>
      <label class="check"><input type="checkbox" name="localPay" ${fr?.localPay ? 'checked' : ''}> 지역화폐로 결제</label>
      ${field('메모 (선택)', inputText('note', fr?.note, '고속도로, 셀프'))}`,
    actions: editActions(!!fr),
    onOpen: (b) => {
      const f = modalForm.elements;
      if (!fr) setTimeout(() => f.odometer.focus(), 50); // 주유소에서 바로 계기판 숫자부터 입력
      const total = $('#fuelTotal', b);
      const upd = () => {
        const p = num(f.pricePerLiter.value);
        if (mode === 'amount') {
          const a = num(f.amount.value);
          total.textContent = a > 0 && p > 0 ? `주유량 ${(Math.round((a / p) * 100) / 100).toFixed(2)} L로 기록됩니다` : a > 0 ? '단가를 넣으면 주유량(L)을 계산합니다.' : '';
        } else {
          const l = num(f.liters.value);
          total.textContent = l > 0 && p > 0 ? `총액 ${fmtWon(l * p)}` : '';
        }
      };
      // 주유소를 고르면 그 주유소에서 마지막으로 넣은 단가를 채움 (직접 고친 단가는 덮어쓰지 않음)
      let priceTouched = !!fr;
      const hint = $('#priceHint', b);
      const applyStation = () => {
        const sp = stationPrice(f.station.value, fr?.id);
        if (findLocalPay(f.station.value)) f.localPay.checked = true;
        if (!sp) return (hint.textContent = '');
        const [, m, d] = sp.date.split('-');
        if (!priceTouched) {
          f.pricePerLiter.value = sp.price;
          hint.textContent = `이 주유소 지난 단가(${+m}/${+d})를 넣었습니다. 오늘 주유기 단가와 다르면 고쳐 주세요.`;
        } else if (num(f.pricePerLiter.value) !== sp.price) {
          hint.textContent = `참고: 이 주유소 지난 단가 ${fmtKm(sp.price)}원 (${+m}/${+d})`;
        } else hint.textContent = '';
        upd();
      };
      f.pricePerLiter.addEventListener('input', () => {
        priceTouched = true;
        hint.textContent = '';
      });
      const setMode = (m) => {
        mode = m;
        $('#litersWrap', b).hidden = m !== 'liters';
        $('#amountWrap', b).hidden = m !== 'amount';
        $('#priceReq', b).hidden = m !== 'amount';
        b.querySelectorAll('[data-mode]').forEach((c) => {
          c.classList.toggle('on', c.dataset.mode === m);
          c.setAttribute('aria-pressed', c.dataset.mode === m);
        });
        upd();
      };
      b.querySelectorAll('[data-mode]').forEach((c) => c.addEventListener('click', () => setMode(c.dataset.mode)));
      setMode(mode);
      f.liters.addEventListener('input', upd);
      f.amount.addEventListener('input', upd);
      f.pricePerLiter.addEventListener('input', upd);
      f.station.addEventListener('change', applyStation);
      f.station.addEventListener('input', () => {
        if (pastStations().includes(f.station.value)) applyStation(); // 자동완성 목록에서 고른 경우
      });
      const msg = $('#nearMsg', b), list = $('#nearList', b), mapBox = $('#nearMap', b);
      const pick = (r) => {
        f.station.value = r.name;
        f.localPay.checked = !!findLocalPay(r.name);
        list.innerHTML = '';
        msg.textContent = '';
        mapBox.hidden = true;
        mapBox.innerHTML = '';
        sortBox.hidden = true;
        wideBtn.hidden = true;
        applyStation();
        if (r.price > 0) {
          // 오늘 오피넷 가격이 있으면 지난 단가 대신 그 값을 넣음
          f.pricePerLiter.value = r.price;
          priceTouched = true;
          hint.textContent = `오늘 오피넷 가격 ${fmtKm(r.price)}원을 넣었습니다. 주유기 단가와 다르면 고쳐 주세요.`;
          upd();
        }
      };
      // 내 주유소 단추: 이름과 오늘 가격(알면)을 바로 채움
      b.querySelectorAll('[data-fav]').forEach((c) =>
        c.addEventListener('click', () => {
          const s = state.stations.find((x) => x.id === c.dataset.fav);
          if (s) pick({ name: s.name, price: favPrice(s) || 0 });
        })
      );
      const sortBox = $('#nearSort', b);
      const wideBtn = $('#nearWide', b);
      let nearRows = [], nearKakao = null, nearAt = null;
      const drawList = (rows) => {
        list.innerHTML = rows
          .map((r, i) => {
            const lp = findLocalPay(r.name);
            const sp = r.price ? null : stationPrice(r.name, fr?.id);
            const right = r.price ? `<b class="price">${fmtKm(r.price)}원</b> · ` : sp ? `지난 ${fmtKm(sp.price)}원 · ` : '';
            return `<button type="button" data-i="${i}"><span>${esc(r.name)} ${lp ? `<span class="badge accent">${esc(lp.card)}</span>` : ''}</span><span class="muted num">${right}${fmt1(r.km)} km</span></button>`;
          })
          .join('');
        list.querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => pick(rows[Number(btn.dataset.i)])));
      };
      const show = (order) => {
        const rows = [...nearRows].sort(order === 'price' ? (a, b) => (a.price || 1e9) - (b.price || 1e9) || a.km - b.km : (a, b) => a.km - b.km);
        sortBox.querySelectorAll('[data-sort]').forEach((c) => {
          c.classList.toggle('on', c.dataset.sort === order);
          c.setAttribute('aria-pressed', c.dataset.sort === order);
        });
        if (nearKakao) drawKakaoMap(nearKakao, mapBox, nearAt.lat, nearAt.lng, rows, pick, !nearAt.where);
        drawList(rows);
      };
      sortBox.querySelectorAll('[data-sort]').forEach((c) => c.addEventListener('click', () => show(c.dataset.sort)));
      const finish = (rows, label) => {
        nearRows = rows;
        const priced = rows.filter((r) => r.price).length;
        msg.textContent = `${nearAt.where ? `'${nearAt.where}' 근처` : '주변'} ${nearAt.radius / 1000}km ${rows.length}곳${priced ? ` · 오늘 가격 ${priced}곳` : ''} · ${label}`;
        sortBox.hidden = !priced;
        wideBtn.hidden = nearAt.radius >= WIDE_RADIUS;
        show('near');
      };
      // 카카오맵 키가 있으면 지도와 카카오 장소 검색, 없거나 실패하면 공개 지도(OpenStreetMap) 목록. 오늘 가격은 오피넷(가능할 때)
      const showNearby = async (lat, lng, radius = NEAR_RADIUS, where = '') => {
        msg.textContent = where ? `'${where}' 근처 주유소를 찾는 중…` : '주변 주유소를 찾는 중…';
        list.innerHTML = '';
        wideBtn.hidden = true;
        try {
          const res = await lookupNearby(lat, lng, radius);
          nearAt = { lat, lng, radius, where };
          if (!res.rows.length) {
            wideBtn.hidden = radius >= WIDE_RADIUS;
            mapBox.hidden = true;
            return (msg.textContent = res.empty + (wideBtn.hidden ? ' 이름을 직접 입력해 주세요.' : ''));
          }
          nearKakao = res.kakao;
          mapBox.hidden = !res.kakao;
          finish(res.rows, res.label);
        } catch (_) {
          msg.textContent = '주유소 조회에 응답이 없습니다. 이름을 직접 입력해 주세요.';
        }
      };
      wideBtn.addEventListener('click', () => nearAt && showNearby(nearAt.lat, nearAt.lng, WIDE_RADIUS, nearAt.where));
      bindPlaceSearch($('#nearQ', b), $('#nearQBtn', b), async (q) => {
        msg.textContent = `'${q}' 위치를 찾는 중…`;
        try {
          const p = await findPlace(q);
          showNearby(p.lat, p.lng, NEAR_RADIUS, p.name);
        } catch (err) {
          msg.textContent = err.message;
        }
      });
      $('#nearBtn', b).addEventListener('click', () => {
        if (!('geolocation' in navigator)) return (msg.textContent = '이 브라우저는 위치 기능을 지원하지 않습니다.');
        msg.textContent = '현재 위치를 찾는 중…';
        list.innerHTML = '';
        mapBox.hidden = true;
        navigator.geolocation.getCurrentPosition(
          (pos) => showNearby(pos.coords.latitude, pos.coords.longitude),
          (err) => {
            msg.textContent = err.code === err.PERMISSION_DENIED ? '위치 권한이 꺼져 있어 주변 주유소를 찾을 수 없습니다.' : '현재 위치를 확인하지 못했습니다.';
          },
          { enableHighAccuracy: true, timeout: 15000 }
        );
      });
    },
    onSubmit: async (fd, which) => {
      if (which === 'delete') return actions['del-fuel'](fr.id);
      const date = fd.get('date');
      const km = num(fd.get('odometer'));
      const price = num(fd.get('pricePerLiter'));
      let liters = num(fd.get('liters'));
      let amount = null;
      if (!date) return '주유한 날짜를 선택해 주세요.';
      if (km == null || Number.isNaN(km) || km < 0) return '계기판의 주행거리를 km 단위로 입력해 주세요.';
      if (Number.isNaN(price) || (price != null && price < 0)) return '단가는 숫자로 입력해 주세요.';
      if (mode === 'amount') {
        amount = num(fd.get('amount'));
        if (!(amount > 0)) return '결제한 금액을 원 단위로 입력해 주세요.';
        if (!(price > 0)) return '금액으로 넣을 때는 리터당 단가가 필요합니다. 주유기 화면의 단가를 넣어 주세요.';
        liters = amount / price;
      } else if (!(liters > 0)) return '주유한 리터 수를 입력해 주세요.';
      const bad = checkOdometer(date, Math.round(km), fr?.id);
      if (bad) return bad;
      const data = {
        date,
        odometer: Math.round(km),
        liters: Math.round(liters * 100) / 100,
        pricePerLiter: price > 0 ? Math.round(price) : null,
        amount: amount ? Math.round(amount) : null,
        fullTank: fd.get('fullTank') === 'on',
        station: fd.get('station').trim() || null,
        localPay: fd.get('localPay') === 'on',
        note: fd.get('note').trim() || null,
      };
      if (!fr) state.prefs.fuelMode = mode; // 다음에도 같은 방식으로
      // 방금 저장한 기록이 보이도록 그 연·월을 펼침
      if (fuelUi.car !== carId()) fuelUi = { car: carId(), year: null, open: new Map() };
      fuelUi.year = date.slice(0, 4);
      fuelUi.open.set(date.slice(0, 7), true);
      if (fr) {
        Object.assign(fr, data);
        await commit('주유 기록을 고쳤습니다.');
        return;
      }
      const fid = uid();
      state.fuel.push({ id: fid, carId: carId(), ...data, by: me() });
      const eco = fuelStats().eco.get(fid);
      await commit(eco ? `주유를 저장했습니다. 이번 연비 ${fmt1(eco)} km/L` : '주유를 저장했습니다.');
    },
  });
}

/* ───────────── 지역화폐 가맹 주유소 ───────────── */
function formLocalPay() {
  const all = window.LOCALPAY_STATIONS || [];
  const cities = [...new Set(all.map((s) => s.city))];
  let city = '';
  openModal({
    title: '지역화폐 가맹 주유소',
    desc: '지역화폐 카드로 결제되는 주유소 참고 목록입니다. 가맹 여부는 연매출 기준에 따라 바뀌니 주유 전에 매장에 확인해 주세요.',
    body: `<input type="search" id="lpQ" placeholder="주유소 이름이나 도로명으로 찾기" style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--bg);width:100%">
      <div class="chips-pick"><button type="button" class="chip on" data-city="">전체</button>${cities
        .map((c) => `<button type="button" class="chip" data-city="${esc(c)}">${esc(c)} · ${esc(all.find((s) => s.city === c).card)}</button>`)
        .join('')}</div>
      <div class="small muted" id="lpCount"></div>
      <ul class="list" id="lpList"></ul>`,
    actions: '<button type="button" class="btn primary" data-close>닫기</button>',
    onOpen: (b) => {
      const q = $('#lpQ', b), list = $('#lpList', b), count = $('#lpCount', b);
      const draw = () => {
        const term = normName(q.value);
        const rows = all.filter((s) => (!city || s.city === city) && (!term || normName(s.name + s.address).includes(term)));
        count.textContent = `공개된 목록 중 ${rows.length}곳`;
        list.innerHTML = rows.length
          ? rows.map((s) => `<li><div class="grow"><div class="title">${esc(s.name)}</div><div class="meta">${esc(s.city)} ${esc(s.address)}</div></div><span class="badge accent">${esc(s.card)}</span></li>`).join('')
          : '<li class="muted">찾는 결과가 없습니다. 이름을 짧게 입력해 보세요.</li>';
      };
      q.addEventListener('input', draw);
      b.querySelectorAll('[data-city]').forEach((c) =>
        c.addEventListener('click', () => {
          city = c.dataset.city;
          b.querySelectorAll('[data-city]').forEach((x) => x.classList.toggle('on', x === c));
          draw();
        })
      );
      draw();
    },
  });
}

/* ───────────── 주행 상세 ───────────── */
function viewTripModal(id) {
  const t = state.trips.find((x) => x.id === id);
  if (!t) return;
  const s = new Date(t.startedAt), e = new Date(t.endedAt);
  const hrs = (e - s) / 3600000;
  openModal({
    title: `${fmt1(t.distanceKm)} km 주행`,
    desc: `${fmtTime(t.startedAt)} – ${e.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}${t.by ? ` · ${t.by}` : ''}`,
    body: `<svg class="route-lg route" viewBox="0 0 320 180" aria-label="주행 경로"><path d="${routePath(t.points, 320, 180, 12)}"/></svg>
      <div class="grid2">${stat('시간', durText(e - s))}${stat('평균 속도', hrs > 0 ? fmt1(t.distanceKm / hrs) : '—', 'km/h')}</div>
      <p class="small muted" style="margin:0">${t.points.length}개 GPS 지점. 지도 배경 없이 경로 모양만 표시합니다.</p>`,
    actions: '<button type="button" class="btn primary" data-close>닫기</button>',
  });
}

/* ═════════════ 가족 공유 (Supabase 동기화) ═════════════ */
const CFG = window.GARAGE_CONFIG || {};
const configOk = () => /^https:\/\/[^/]+|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(CFG.supabaseUrl || '') && !!CFG.supabaseAnonKey;
const apiBase = () => String(CFG.supabaseUrl).replace(/\/+$/, '');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
async function authCall(path, body) {
  const r = await fetch(apiBase() + '/auth/v1' + path, {
    method: 'POST',
    headers: { apikey: CFG.supabaseAnonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status, j.msg || j.error_description || j.message || j.error || `HTTP ${r.status}`);
  return j;
}
async function setSession(j) {
  session = {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    // 서버가 주는 expires_at 대신 '받은 순간의 이 기기 시각 + 유효 시간'으로 저장합니다(기기 시계가 틀려도 안전).
    expires_at: Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
    user: { id: j.user?.id ?? session?.user?.id, email: j.user?.email ?? session?.user?.email },
  };
  await dbPut({ session });
}
async function signOutLocal() {
  session = null;
  await dbPut({ session: null });
}
let refreshing = null;
function refreshSession() {
  if (!session) return Promise.reject(new HttpError(401, '로그인이 필요합니다.'));
  if (!refreshing) {
    refreshing = authCall('/token?grant_type=refresh_token', { refresh_token: session.refresh_token })
      .then(setSession)
      .catch(async (e) => {
        // 네트워크 오류면 로그인을 유지하고, 토큰이 거부된 경우에만 로그아웃
        if (e instanceof HttpError && (e.status === 400 || e.status === 401)) await signOutLocal();
        throw e;
      })
      .finally(() => (refreshing = null));
  }
  return refreshing;
}
async function accessToken() {
  if (!session) throw new HttpError(401, '로그인이 필요합니다.');
  if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;
  await refreshSession();
  return session.access_token;
}
async function rest(method, path, body, prefer, retried = false) {
  const headers = { apikey: CFG.supabaseAnonKey, Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(apiBase() + '/rest/v1' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    // 토큰이 거부되면 바로 로그아웃하지 않고, 한 번 새로 받아서 다시 시도합니다.
    if (r.status === 401 && !retried && session) {
      await refreshSession();
      return rest(method, path, body, prefer, true);
    }
    if (r.status === 401) await signOutLocal();
    throw new HttpError(r.status, j.message || j.hint || `HTTP ${r.status}`);
  }
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

// 마지막으로 서버와 맞춘 내용(스냅샷)과 비교해서, 바뀐 기록만 올립니다.
function flatten(st) {
  const m = new Map();
  for (const [kind, list] of KINDS) for (const o of st[list]) m.set(o.id, { kind, json: JSON.stringify(o) });
  return m;
}
let snapshot = new Map();
function trackChanges() {
  const now = flatten(state);
  for (const [id, v] of now) {
    const old = snapshot.get(id);
    // t = 이 기기에서 고친 시각. 두 휴대폰이 같은 기록을 고쳤을 때 더 나중에 고친 쪽을 남기는 데 씁니다.
    if (!old || old.json !== v.json) sync.pending[id] = { kind: v.kind, v: ++sync.seq, t: Date.now() };
  }
  for (const [id, v] of snapshot) if (!now.has(id)) sync.pending[id] = { kind: v.kind, deleted: true, v: ++sync.seq, t: Date.now() };
  snapshot = now;
}

let syncStatus = 'off'; // off | ok | syncing | pending | offline | error | login
let syncError = '';
let stationSyncBlocked = false; // 서버가 '내 주유소' 기록을 받지 못함 → supabase-setup.sql 다시 실행 필요
let syncing = false;
let tabReloadLater = false;
let syncAgain = false;
let syncTimer = null;
const syncReady = () => configOk() && !!session && !!sync.householdId;
function computeStatus() {
  if (!sync.householdId) return 'off';
  if (!session) return 'login';
  if (syncing) return 'syncing';
  if (syncStatus === 'error' || syncStatus === 'offline') return syncStatus;
  return Object.keys(sync.pending).length ? 'pending' : 'ok';
}
const STATUS_TEXT = {
  off: '가족 공유 꺼짐',
  ok: '동기화됨',
  syncing: '동기화 중…',
  pending: '올릴 기록이 있음',
  offline: '오프라인 — 연결되면 자동으로 올립니다',
  error: '동기화 오류',
  login: '다시 로그인 필요',
};
function renderSyncDot() {
  const dot = $('#syncDot');
  const s = computeStatus();
  dot.hidden = s === 'off';
  dot.className = `sync-dot ${s}`;
  dot.title = STATUS_TEXT[s] + (sync.lastSync ? ` · 마지막 동기화 ${fmtTime(sync.lastSync)}` : '');
  dot.setAttribute('aria-label', dot.title);
}
function scheduleSync(delay = 800) {
  if (!syncReady()) return renderSyncDot();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, delay);
}
async function syncNow() {
  if (!syncReady()) return renderSyncDot();
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  renderSyncDot();
  try {
    await pushPending();
    await pullRemote();
    sync.lastSync = new Date().toISOString();
    syncStatus = 'ok';
    syncError = '';
    await dbPut({ sync });
  } catch (e) {
    console.warn('sync', e);
    if (!navigator.onLine || e instanceof TypeError) {
      syncStatus = 'offline';
    } else {
      syncStatus = 'error';
      syncError = e.status === 401 || !session ? '로그인이 만료되었습니다.' : e.message || '알 수 없는 오류';
    }
  } finally {
    syncing = false;
    renderSyncDot();
    if (tabReloadLater) {
      tabReloadLater = false;
      reloadFromDb().catch((err) => console.warn('tab sync', err));
    }
    if (syncAgain) {
      syncAgain = false;
      scheduleSync(300);
    }
  }
}
// 고친 시각: 서버 기록에 함께 올린 _t(이 앱이 넣음). 없으면 서버 저장 시각.
// 휴대폰 시계가 크게 틀려도 늘 이기지 않도록, 고친 시각은 서버 저장 시각보다 10분 넘게 늦을 수 없게 합니다.
const editTime = (row) => {
  const srv = Date.parse(row.updated_at) || 0;
  const t = Number(row.data?._t) || srv;
  return srv ? Math.min(t, srv + 600000) : t;
};
// PostgREST 목록·필터 안에 넣을 값: 큰따옴표로 감싸고 \ 와 " 를 이스케이프
const pq = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
async function pushPending() {
  const hh = encodeURIComponent(sync.householdId);
  const ids = Object.keys(sync.pending);
  let lostEdits = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    // 올리기 전에 서버의 현재 내용을 보고, 그사이 다른 휴대폰이 고치거나 지운 기록인지 확인합니다.
    const inList = encodeURIComponent(chunk.map(pq).join(','));
    const server = await rest('GET', `/entries?select=id,kind,data,deleted,updated_at&household_id=eq.${hh}&id=in.(${inList})`);
    const srv = new Map((server || []).map((r) => [r.id, r]));
    const sent = {};
    const rows = [];
    let localChanged = false;
    for (const id of chunk) {
      const p = sync.pending[id];
      if (!p) continue;
      const obj = p.deleted ? null : state[LIST_OF[p.kind]].find((o) => o.id === id);
      const mineDeleted = !obj;
      const s = srv.get(id);
      // 이 기기가 마지막으로 본 뒤 서버 내용이 바뀌었으면 충돌. 삭제가 이기고, 아니면 더 나중에 고친 쪽이 이깁니다.
      if (s && id in sync.ver && s.updated_at !== sync.ver[id]) {
        const theirsWins = s.deleted || (!mineDeleted && editTime(s) > (p.t || 0));
        if (theirsWins) {
          if (!mineDeleted) lostEdits++;
          delete sync.pending[id];
          if (applyRemote(s, true)) localChanged = true;
          continue;
        }
      }
      sent[id] = p.v;
      rows.push(
        mineDeleted
          ? { household_id: sync.householdId, id, kind: p.kind, data: null, deleted: true }
          : { household_id: sync.householdId, id, kind: p.kind, data: { ...obj, _t: p.t || Date.now() }, deleted: false }
      );
    }
    // 내 주유소는 따로 올립니다. 서버 설정(SQL)을 아직 새로 실행하지 않아 거절되더라도
    // 다른 기록의 동기화는 멈추지 않도록 그 기록만 남겨 두고 다음에 다시 시도합니다.
    const stRows = rows.filter((r) => r.kind === 'station');
    const others = rows.filter((r) => r.kind !== 'station');
    if (others.length) {
      const res = await rest('POST', '/entries?on_conflict=household_id,id&select=id,updated_at', others, 'resolution=merge-duplicates,return=representation');
      for (const r of res || []) sync.ver[r.id] = r.updated_at;
    }
    if (stRows.length) {
      try {
        const res = await rest('POST', '/entries?on_conflict=household_id,id&select=id,updated_at', stRows, 'resolution=merge-duplicates,return=representation');
        for (const r of res || []) sync.ver[r.id] = r.updated_at;
        stationSyncBlocked = false;
      } catch (e) {
        if (!(e instanceof HttpError) || e.status === 401) throw e;
        for (const r of stRows) delete sent[r.id];
        if (!stationSyncBlocked) console.warn('station sync', e);
        stationSyncBlocked = true;
      }
    }
    // 올리는 사이에 다시 바뀐 기록은 남겨 두었다가 다음에 올립니다.
    for (const id of Object.keys(sent)) if (sync.pending[id] && sync.pending[id].v === sent[id]) delete sync.pending[id];
    if (localChanged) {
      ensureCar();
      snapshot = flatten(state);
      await dbPut({ state, sync });
      redraw();
    } else await dbPut({ sync });
  }
  if (lostEdits) toast(`다른 휴대폰에서 같은 기록을 더 나중에 고쳐서, 이 휴대폰의 수정 ${lostEdits}건 대신 그 내용을 반영했습니다.`);
}
// 입력 중인 양식을 방해하지 않도록, 대화상자가 열려 있으면 닫힐 때 다시 그립니다.
function redraw() {
  if (!modal.open) render();
  else {
    needRender = true;
    renderHeader();
  }
}
async function pullRemote() {
  // 서버 시각 기준. 같은 시각에 들어온 기록을 놓치지 않도록 10초 겹쳐서 가져옵니다(중복은 무시됨).
  const start = sync.lastPull ? new Date(Date.parse(sync.lastPull.replace(/(\.\d{3})\d+/, '$1')) - 10000).toISOString() : '1970-01-01T00:00:00.000Z';
  const hh = encodeURIComponent(sync.householdId);
  let after = null; // 페이지 경계: (updated_at, id) 순서로 이어 받아서 같은 시각의 기록도 빠뜨리지 않습니다.
  let changed = false;
  let maxTs = sync.lastPull;
  for (;;) {
    const filter = after
      ? 'or=' + encodeURIComponent(`(updated_at.gt.${pq(after.ts)},and(updated_at.eq.${pq(after.ts)},id.gt.${pq(after.id)}))`)
      : 'updated_at=gte.' + encodeURIComponent(start);
    const rows = await rest('GET', `/entries?select=id,kind,data,deleted,updated_at&household_id=eq.${hh}&${filter}&order=updated_at.asc,id.asc&limit=500`);
    for (const row of rows) {
      // 잘못된 기록 하나 때문에 동기화 전체가 멈추지 않도록 그 기록만 건너뜁니다.
      try {
        if (applyRemote(row)) changed = true;
      } catch (err) {
        console.warn('skip row', row && row.id, err);
      }
      if (!maxTs || row.updated_at > maxTs) maxTs = row.updated_at;
    }
    if (rows.length < 500) break;
    const last = rows[rows.length - 1];
    after = { ts: last.updated_at, id: last.id };
  }
  sync.lastPull = maxTs;
  if (changed) {
    ensureCar();
    snapshot = flatten(state);
    await dbPut({ state, sync });
    redraw();
  }
}
function applyRemote(row, force = false) {
  if (!force && sync.pending[row.id]) return false; // 이 기기에서 바꾼 뒤 아직 못 올린 기록은 올릴 때 비교합니다
  const list = LIST_OF[row.kind];
  if (!list) return false;
  sync.ver[row.id] = row.updated_at;
  // 같은 id가 다른 종류로 바뀌었으면 예전 목록에서 뺍니다.
  for (const [, l] of KINDS) if (l !== list) {
    const j = state[l].findIndex((o) => o.id === row.id);
    if (j >= 0) state[l].splice(j, 1);
  }
  const idx = state[list].findIndex((o) => o.id === row.id);
  if (row.deleted) {
    if (idx < 0) return false;
    state[list].splice(idx, 1);
    return true;
  }
  const norm = row.data && NORM[row.kind]({ ...row.data, id: row.id }, row.data.carId);
  if (!norm) return false;
  // 이 버전이 모르는 새 항목(새 버전 앱이 넣은 것)도 지우지 않고 그대로 둡니다.
  const obj = { ...row.data, ...norm };
  delete obj._t;
  if (idx >= 0) {
    if (JSON.stringify(state[list][idx]) === JSON.stringify(obj)) return false;
    state[list][idx] = obj;
  } else state[list].push(obj);
  return true;
}
async function joinedHousehold(h) {
  sync = { ...emptySync(), householdId: h.id, householdName: h.name, inviteCode: h.invite_code };
  snapshot = flatten(state);
  await dbPut({ sync });
  syncStatus = 'ok';
  // 가족 기록을 먼저 받은 뒤, 이 기기에만 있는 기록만 올립니다.
  // (다시 참여할 때 이 기기의 옛 내용이 가족이 고친 기록을 덮어쓰지 않도록)
  await pullRemote();
  for (const [id, v] of flatten(state)) if (!(id in sync.ver)) sync.pending[id] = { kind: v.kind, v: ++sync.seq, t: Date.now() };
  snapshot = flatten(state);
  await dbPut({ state, sync });
  await syncNow();
  render();
}
async function leaveHousehold() {
  // 서버의 가족 명단에서도 빠집니다(휴대폰을 잃어버렸을 때 그 계정이 기록을 계속 보지 못하도록).
  if (session && sync.householdId) {
    try {
      await rest('DELETE', `/members?household_id=eq.${encodeURIComponent(sync.householdId)}&user_id=eq.${encodeURIComponent(session.user.id)}`);
    } catch (e) {
      console.warn('leave', e);
    }
  }
  sync = emptySync();
  snapshot = new Map();
  syncStatus = 'off';
  await dbPut({ sync });
  render();
}

/* ───────────── 가족 공유 화면 ───────────── */
let lastEmail = '';
function formShare() {
  if (!configOk()) {
    openModal({
      title: '가족 공유',
      desc: '두 휴대폰의 기록을 클라우드로 자동 동기화합니다.',
      body: `<div class="notice warn"><div class="grow">아직 클라우드가 연결되지 않았습니다. <b>config.js</b> 파일에 Supabase 주소와 키를 넣고 다시 올려 주세요. 방법은 README.md의 “가족 공유 설정”에 있습니다.</div></div>`,
      actions: '<button type="button" class="btn primary" data-close>닫기</button>',
    });
    return;
  }
  const nameField = field('내 이름 (기록에 표시)', inputText('myName', state.prefs.myName, '예: 남편, 아내', 'maxlength="12"'), '누가 기록했는지 서로 알 수 있게 기록마다 붙습니다.');

  // 1) 로그인 전: 이메일 + 비밀번호 (메일을 주고받지 않음)
  if (!session) {
    openModal({
      title: '가족 공유 · 로그인',
      desc: '처음이면 ‘가입하기’, 이미 가입했으면 ‘로그인’을 누르세요. 가족은 각자 자기 이메일로 가입합니다.',
      body: `${field('이메일', `<input name="email" type="email" autocomplete="username" placeholder="me@example.com" value="${esc(lastEmail)}">`)}
        ${field('비밀번호', `<input name="password" type="password" autocomplete="current-password" minlength="6" placeholder="6자 이상">`, '이 앱 전용으로 새로 정해 주세요. 휴대폰의 비밀번호 저장 기능을 쓰면 편합니다.')}
        <label class="check"><input type="checkbox" id="showPw"> 비밀번호 보이기</label>
        <p class="small muted" style="margin:0">비밀번호를 잊었으면 이메일을 넣고 <button type="submit" class="linklike" value="reset">비밀번호 다시 정하기</button>를 누르세요. 메일로 받은 링크를 이 휴대폰에서 열면 새 비밀번호를 정할 수 있습니다.</p>`,
      actions: `<button type="button" class="btn" data-close>취소</button><button type="submit" class="btn" value="signup">가입하기</button><button type="submit" class="btn primary" value="login">로그인</button>`,
      onOpen: (b) => {
        const pw = modalForm.elements.password;
        $('#showPw', b).addEventListener('change', (e) => (pw.type = e.target.checked ? 'text' : 'password'));
        // 가입할 때는 휴대폰이 새 비밀번호를 제안·저장하도록
        b.closest('form').querySelectorAll('[value=signup],[value=login]').forEach((btn) =>
          btn.addEventListener('pointerdown', () => pw.setAttribute('autocomplete', btn.value === 'signup' ? 'new-password' : 'current-password'))
        );
      },
      onSubmit: async (fd, which) => {
        const email = String(fd.get('email') || '').trim();
        const password = String(fd.get('password') || '');
        lastEmail = email;
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return '이메일 주소를 확인해 주세요.';
        if (which === 'reset') {
          try {
            await authCall('/recover?redirect_to=' + encodeURIComponent(location.origin + location.pathname), { email });
            return `${email}로 비밀번호 재설정 메일을 보냈습니다. 메일의 링크를 이 휴대폰에서 눌러 주세요. 메일이 안 보이면 스팸함도 확인해 주세요.`;
          } catch (e) {
            if (e instanceof TypeError) return '인터넷 연결을 확인해 주세요.';
            if (e.status === 429) return '메일을 너무 자주 요청했습니다. 한 시간쯤 뒤에 다시 시도해 주세요.';
            return `메일을 보내지 못했습니다: ${e.message}`;
          }
        }
        if (password.length < 6) return '비밀번호는 6자 이상으로 입력해 주세요.';
        try {
          let j;
          if (which === 'signup') {
            j = await authCall('/signup', { email, password });
            if (!j.access_token) return '가입은 됐지만 바로 로그인되지 않았습니다. Supabase에서 ‘Confirm email’이 꺼져 있는지 확인해 주세요.';
          } else {
            j = await authCall('/token?grant_type=password', { email, password });
          }
          await setSession(j);
          // 이미 가족에 속해 있으면 바로 연결
          const hs = await rest('GET', '/households?select=id,name,invite_code&order=created_at.asc');
          if (hs && hs.length && !sync.householdId) await joinedHousehold(hs[0]);
          else if (sync.householdId) scheduleSync(0);
          formShare();
          return false;
        } catch (e) {
          if (e instanceof TypeError) return '인터넷 연결을 확인해 주세요.';
          if (e.status === 429) return '시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.';
          if (which === 'signup' && /already|registered|exists/i.test(e.message)) return '이미 가입된 이메일입니다. ‘로그인’을 눌러 주세요.';
          if (which === 'signup' && /password/i.test(e.message)) return `비밀번호를 더 길고 복잡하게 정해 주세요. (${e.message})`;
          if (which === 'login' && /invalid/i.test(e.message)) return '이메일이나 비밀번호가 맞지 않습니다. 처음이라면 ‘가입하기’를 눌러 주세요.';
          return `처리하지 못했습니다: ${e.message}`;
        }
      },
    });
    return;
  }

  // 2) 로그인했지만 가족이 없음
  if (!sync.householdId) {
    openModal({
      title: '가족 공유',
      desc: `${session.user.email ?? ''}로 로그인했습니다.`,
      body: `${nameField}
        <section class="panel" style="padding:12px"><b>처음이라면: 새 가족 만들기</b>
          <p class="small muted" style="margin:4px 0 8px">만든 뒤 나오는 초대 코드를 가족에게 알려 주세요.</p>
          ${field('가족 이름', inputText('hname', '우리 집', '우리 집', 'maxlength="20"'))}
          <button type="submit" class="btn primary small" value="create" style="margin-top:8px">새 가족 만들기</button></section>
        <section class="panel" style="padding:12px"><b>초대 코드를 받았다면: 참여하기</b>
          ${field('초대 코드', `<input name="code" type="text" autocapitalize="characters" maxlength="12" placeholder="ABCD2345" style="text-transform:uppercase;letter-spacing:.1em">`)}
          <button type="submit" class="btn small" value="join" style="margin-top:8px">참여하기</button></section>
        <p class="small muted" style="margin:0">이 기기에 이미 있는 차와 기록은 가족 기록에 합쳐집니다.</p>`,
      actions: '<button type="submit" class="btn ghost" value="logout">로그아웃</button><span class="spacer"></span><button type="button" class="btn" data-close>닫기</button>',
      onSubmit: async (fd, which) => {
        state.prefs.myName = String(fd.get('myName') || '').trim();
        await dbPut({ state });
        try {
          if (which === 'logout') {
            await signOutLocal();
            formShare();
            return false;
          }
          let h;
          if (which === 'create') h = await rest('POST', '/rpc/create_household', { p_name: String(fd.get('hname') || '').trim() });
          else {
            const code = String(fd.get('code') || '').trim().toUpperCase();
            if (code.length < 6) return '초대 코드를 입력해 주세요.';
            h = await rest('POST', '/rpc/join_household', { p_code: code });
          }
          if (Array.isArray(h)) h = h[0];
          await joinedHousehold(h);
          toast(which === 'create' ? '가족을 만들었습니다. 초대 코드를 알려 주세요.' : `“${h.name}”에 참여했습니다.`);
          formShare();
          return false;
        } catch (e) {
          if (e instanceof TypeError) return '인터넷 연결을 확인해 주세요.';
          if (/invalid code/i.test(e.message)) return '초대 코드를 찾을 수 없습니다. 다시 확인해 주세요.';
          return `처리하지 못했습니다: ${e.message}`;
        }
      },
    });
    return;
  }

  // 3) 가족 공유 중
  const pend = Object.keys(sync.pending).length;
  const st = computeStatus();
  openModal({
    title: '가족 공유',
    desc: `${sync.householdName} · ${session.user.email ?? ''}`,
    body: `
      <div class="panel" style="padding:12px;text-align:center">
        <div class="small muted">초대 코드</div>
        <div class="invite num">${esc(sync.inviteCode)}</div>
        <div class="small muted">가족이 앱 → 가족 공유 → 로그인 → <b>참여하기</b>에서 이 코드를 넣으면 됩니다.</div>
        <div class="btn-row" style="justify-content:center;margin-top:8px"><button type="button" class="btn small" id="shareCode">코드 보내기</button><button type="button" class="btn small" id="rotateCode" hidden>코드 바꾸기</button></div>
      </div>
      <div class="stack" style="gap:6px">
        <div><span class="sync-dot ${st}"></span><b>${STATUS_TEXT[st]}</b></div>
        <div class="small muted">${sync.lastSync ? `마지막 동기화 ${fmtTime(sync.lastSync)}` : '아직 동기화하지 않았습니다.'}${pend ? ` · 올릴 기록 ${pend}건` : ''}</div>
        ${st === 'error' ? `<div class="small" style="color:var(--bad)">${esc(syncError)}</div>` : ''}
        <div class="small muted" id="memberCount"></div>
        <ul class="list" id="memberList"></ul>
      </div>
      ${nameField}
      <small class="muted">앱을 열 때와 기록할 때마다, 그리고 열어 둔 동안 30초마다 자동으로 동기화합니다. 인터넷이 없을 때 기록한 것은 연결되면 올라갑니다.</small>`,
    actions: `<button type="submit" class="btn ghost danger" value="leave">이 기기 공유 끄기</button><span class="spacer"></span><button type="submit" class="btn" value="now">지금 동기화</button><button type="submit" class="btn primary" value="save">닫기</button>`,
    onOpen: async (b) => {
      $('#shareCode', b).addEventListener('click', async () => {
        const text = `차계부 가족 초대 코드: ${sync.inviteCode}\n앱 → 가족 공유 → 로그인 → 참여하기에서 입력하세요.\n${location.origin}${location.pathname}`;
        try {
          if (navigator.share) await navigator.share({ text });
          else {
            await navigator.clipboard.writeText(text);
            toast('초대 내용을 복사했습니다.');
          }
        } catch (_) {}
      });
      const hid = sync.householdId;
      const countEl = $('#memberCount', b), listEl = $('#memberList', b), rot = $('#rotateCode', b);
      // 다른 가족이 초대 코드를 바꿨으면 새 코드로 맞춤. 가족에서 빠졌으면 알려 줌
      try {
        const hs = await rest('GET', `/households?select=id,name,invite_code&id=eq.${encodeURIComponent(hid)}`);
        if (Array.isArray(hs) && !hs.length) {
          if (countEl) countEl.innerHTML = '<span style="color:var(--bad)">이 계정은 더 이상 이 가족의 구성원이 아닙니다. ‘이 기기 공유 끄기’를 누른 뒤 새 초대 코드로 다시 참여해 주세요.</span>';
          return;
        }
        if (hs && hs[0] && hs[0].invite_code !== sync.inviteCode) {
          sync.inviteCode = hs[0].invite_code;
          await dbPut({ sync });
          const inv = $('.invite', b);
          if (inv) inv.textContent = sync.inviteCode;
        }
      } catch (_) {}
      const drawMembers = async () => {
        let mem = null, canManage = false;
        try {
          mem = await rest('POST', '/rpc/household_members', { h: hid });
          canManage = !!(await rest('POST', '/rpc/can_manage', { h: hid }));
        } catch (_) {
          // 서버에 새 기능(SQL)이 아직 없으면 인원수만 표시
          try {
            const m = await rest('GET', `/members?select=user_id&household_id=eq.${encodeURIComponent(hid)}`);
            if (countEl) countEl.textContent = `가족 ${m.length}명이 함께 쓰고 있습니다.`;
          } catch (_) {}
          return;
        }
        if (!countEl) return;
        countEl.textContent = `가족 ${mem.length}명이 함께 쓰고 있습니다.`;
        rot.hidden = !canManage;
        listEl.innerHTML = mem
          .map((m) => {
            const mine = m.user_id === session.user.id;
            return `<li><div class="grow"><div class="title">${esc(m.email || '(이메일 없음)')}</div><div class="meta">${mine ? '나 · ' : ''}${m.is_creator ? '가족을 만든 사람 · ' : ''}${fmtD(String(m.joined_at).slice(0, 10))} 참여</div></div>${
              canManage && !mine ? `<button type="button" class="btn small danger" data-kick="${esc(m.user_id)}" data-email="${esc(m.email || '')}">내보내기</button>` : ''
            }</li>`;
          })
          .join('');
        listEl.querySelectorAll('[data-kick]').forEach((btn) =>
          btn.addEventListener('click', () =>
            confirmBox(`${btn.dataset.email || '이 사람'}을(를) 가족에서 내보낼까요?`, '그 계정은 더 이상 가족 기록을 보거나 고칠 수 없습니다. 그 휴대폰에 이미 있는 기록은 남습니다. 초대 코드를 아는 사람이면 다시 들어올 수 있으니, 코드도 함께 바꾸는 것이 좋습니다.', '내보내기', async () => {
              try {
                await rest('POST', '/rpc/remove_member', { h: hid, u: btn.dataset.kick });
                toast('가족에서 내보냈습니다.');
              } catch (e) {
                toast(`내보내지 못했습니다: ${e.message}`);
              }
              formShare();
            })
          )
        );
      };
      drawMembers();
      rot.addEventListener('click', () =>
        confirmBox('초대 코드를 바꿀까요?', '예전 코드로는 더 이상 참여할 수 없습니다. 이미 참여한 가족은 그대로 함께 씁니다. 코드가 다른 사람에게 알려졌을 때 쓰세요.', '코드 바꾸기', async () => {
          try {
            let code = await rest('POST', '/rpc/rotate_invite', { h: hid });
            if (Array.isArray(code)) code = code[0];
            sync.inviteCode = String(code);
            await dbPut({ sync });
            toast('초대 코드를 바꿨습니다.');
          } catch (e) {
            toast(`바꾸지 못했습니다: ${e.message}`);
          }
          formShare();
        })
      );
    },
    onSubmit: async (fd, which) => {
      const name = String(fd.get('myName') || '').trim();
      if (name !== state.prefs.myName) {
        state.prefs.myName = name;
        await dbPut({ state });
      }
      if (which === 'now') {
        await syncNow();
        formShare();
        return false;
      }
      if (which === 'leave') {
        // 아직 올리지 못한 수정이 있으면 먼저 올려 봅니다.
        if (Object.keys(sync.pending).length) await syncNow();
        const left = Object.keys(sync.pending).length;
        confirmBox(
          '이 기기에서 가족 공유를 끌까요?',
          (left ? `⚠ 아직 가족에게 보내지 못한 수정이 ${left}건 있습니다. 지금 끄면 이 수정은 가족 휴대폰에 전해지지 않을 수 있습니다. 인터넷이 연결된 곳에서 '지금 동기화'를 먼저 눌러 주세요.\n\n` : '') +
            '이 기기의 기록은 그대로 남지만 더 이상 동기화되지 않습니다. 가족의 휴대폰과 클라우드의 기록은 지워지지 않습니다. 나중에 같은 초대 코드로 다시 참여할 수 있습니다.',
          '공유 끄기',
          async () => {
            await leaveHousehold();
            await signOutLocal();
            toast('이 기기의 가족 공유를 껐습니다.');
          }
        );
      }
    },
  });
}

/* ───────────── 설정 · 백업 ───────────── */
function formSettings() {
  const v = car();
  const lb = state.prefs.lastBackup;
  const shared = !!sync.householdId;
  openModal({
    title: '설정',
    body: `
      <section class="stack" style="gap:8px"><b>가족 공유</b>
        <small class="muted">${shared ? `${esc(sync.householdName)} · ${STATUS_TEXT[computeStatus()]}` : '두 휴대폰의 차·주유·정비 기록을 자동으로 맞춥니다.'}</small>
        <div><button type="button" class="btn small primary" data-action="share">${shared ? '공유 상태 보기' : '가족 공유 켜기'}</button></div></section>
      ${v ? `<section class="stack" style="gap:8px"><b>차</b>
        <div class="btn-row"><button type="button" class="btn small" data-action="edit-car" data-id="${esc(v.id)}">${esc(v.nickname)} 정보·알림 기준</button><button type="button" class="btn small" data-action="add-car">차 추가</button></div></section>` : ''}
      <section class="stack" style="gap:8px"><b>배경색</b>
        <small class="muted">이 휴대폰에만 적용됩니다. 밝은 화면과 어두운 화면은 휴대폰 설정을 따릅니다.</small>
        <div class="bg-picks" role="group" aria-label="배경색">${Object.entries(BGS)
          .map(([k, c]) => `<button type="button" class="chip ${k === currentBg() ? 'on' : ''}" data-action="bg" data-id="${k}" aria-pressed="${k === currentBg()}"><span class="bg-dot" style="--l1:${c[1]};--l2:${c[2]};--d1:${c[3]};--d2:${c[4]}"></span>${c[0]}</button>`)
          .join('')}</div></section>
      <section class="stack" style="gap:8px"><b>백업</b>
        <small class="muted">${shared ? '가족 공유 중에는 기록이 클라우드에도 보관됩니다. 따로 보관하고 싶으면 파일로 저장하세요.' : '기록은 이 기기의 브라우저 안에만 있습니다. 폰을 바꾸거나 브라우저 데이터를 지우면 사라지니, 백업 파일을 가끔 저장해 두세요.'} ${
          lb ? `마지막 백업 ${fmtD(lb)}.` : ''
        }</small>
        <div class="btn-row"><button type="button" class="btn small" data-action="export">백업 파일 저장</button><button type="button" class="btn small" data-action="import-file">백업 파일 가져오기</button></div>
        <details><summary class="small" style="cursor:pointer">텍스트로 붙여 넣어 복원 (예전 차계부 백업 포함)</summary>
          <div class="stack" style="gap:8px;margin-top:8px">${field('백업 JSON', '<textarea name="restoreText" placeholder="{ ... }"></textarea>')}
          <button type="submit" class="btn small" value="restore">이 내용 불러오기</button></div></details>
      </section>
      <section class="stack" style="gap:8px"><b>앱 정보</b>
        <small class="muted">차계부 PWA. 휴대폰 브라우저 메뉴의 ‘홈 화면에 추가’(아이폰은 공유 버튼 → 홈 화면에 추가)로 설치하면 앱처럼 쓸 수 있고, 인터넷 없이도 열립니다.</small>
        <small class="muted" id="persistInfo"></small>
      </section>
      ${state.vehicles.length ? `<section class="stack" style="gap:8px"><b>초기화</b><div><button type="submit" class="btn small danger" value="wipe">이 기기의 모든 기록 지우기</button></div></section>` : ''}`,
    actions: '<button type="button" class="btn" data-close>닫기</button>',
    onOpen: async (b) => {
      try {
        if (navigator.storage?.persisted) {
          const p = await navigator.storage.persisted();
          $('#persistInfo', b).textContent = p ? '저장 공간: 영구 보관으로 설정됨 (브라우저가 자동으로 지우지 않음).' : '저장 공간: 일반 보관. 저장 공간이 부족하면 브라우저가 지울 수 있습니다.';
        }
      } catch (_) {}
    },
    onSubmit: async (fd, which) => {
      if (which === 'restore') {
        const text = fd.get('restoreText').trim();
        if (!text) return '백업 내용을 붙여 넣어 주세요.';
        return askRestore(text);
      }
      if (which === 'wipe') {
        confirmBox(
          '이 기기의 모든 기록을 지울까요?',
          shared
            ? '이 기기의 기록만 지우고 가족 공유를 끕니다. 가족의 휴대폰과 클라우드의 기록은 그대로 남습니다.'
            : '모든 차와 기록이 이 기기에서 지워지고 되돌릴 수 없습니다. 먼저 백업 파일을 저장해 두세요.',
          '모두 지우기',
          async () => {
            if (shared) {
              await leaveHousehold();
              await signOutLocal();
            }
            const prefs = { ...emptyState().prefs, myName: state.prefs.myName };
            state = emptyState();
            state.prefs = prefs;
            tab = 'home';
            await commit('이 기기의 기록을 지웠습니다.');
          }
        );
      }
    },
  });
}

function exportBackup() {
  const { prefs, ...data } = state;
  const payload = { app: 'garage-log', version: 2, exportedAt: new Date().toISOString(), data: { ...data, prefs: { lastBackup: today() } } };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `차계부-백업-${today()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  state.prefs.lastBackup = today();
  dbPut({ state }).then(() => {
    render();
    toast('백업 파일을 저장했습니다.');
  });
}

function askRestore(text) {
  let next;
  try {
    const raw = JSON.parse(text);
    const d = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' ? raw.data : raw;
    if (!isBackupShape(d)) throw new Error('shape');
    next = toV2(d);
  } catch (_) {
    return '올바른 백업 JSON이 아닙니다.';
  }
  const cnt = next.readings.length + next.records.length + next.fuel.length + next.trips.length;
  const names = next.vehicles.map((v) => `“${v.nickname}”`).join(', ');
  const merge = async () => {
    for (const [, list] of KINDS) {
      for (const o of next[list]) {
        const i = state[list].findIndex((x) => x.id === o.id);
        // 가족 공유 중에는 이미 있는 기록을 옛 백업 내용으로 덮지 않고, 없는 기록만 더합니다.
        if (i >= 0) {
          if (!sync.householdId) state[list][i] = o;
        }
        else if (!(sync.householdId && o.id in sync.ver)) state[list].push(o); // 가족이 지운 기록은 되살리지 않음
      }
    }
    if (!car()) state.prefs.currentCarId = next.vehicles[0]?.id ?? null;
    tab = 'home';
    await commit('백업을 불러왔습니다.');
  };
  const replace = async () => {
    const prefs = { ...state.prefs, currentCarId: next.vehicles[0]?.id ?? null };
    state = next;
    state.prefs = prefs;
    tab = 'home';
    await commit('백업으로 바꿨습니다.');
  };
  const canReplace = !sync.householdId && state.vehicles.length > 0;
  openModal({
    title: '백업을 불러올까요?',
    desc: `${names || '차 정보 없음'} · 정비 항목 ${next.items.length}개 · 기록 ${cnt}건`,
    body: `<p class="small" style="margin:0">${
      canReplace
        ? '<b>합치기</b>: 지금 기록은 두고 백업의 차와 기록을 더합니다. 같은 기록은 백업 내용으로 바뀝니다.<br><b>바꾸기</b>: 지금 이 기기의 기록을 지우고 백업 내용으로 바꿉니다.'
        : sync.householdId
        ? '지금 기록은 그대로 두고, 백업에만 있는 차와 기록을 더합니다. 가족 공유 중이라 가족의 휴대폰에도 반영됩니다.'
        : '백업의 차와 기록을 불러옵니다.'
    }</p>`,
    actions: `<button type="button" class="btn" data-close>취소</button>${canReplace ? '<button type="submit" class="btn" value="replace">바꾸기</button>' : ''}<button type="submit" class="btn primary" value="merge">${canReplace ? '합치기' : '불러오기'}</button>`,
    onSubmit: async (_fd, which) => {
      if (which === 'replace') await replace();
      else await merge();
    },
  });
}
function importFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json,.txt';
  input.addEventListener('change', async () => {
    const f = input.files[0];
    if (!f) return;
    const err = askRestore(await f.text());
    if (err) toast(err);
  });
  input.click();
}

/* ───────────── 동작 연결 ───────────── */
function confirmDelete(list, id, title, desc, msg) {
  confirmBox(title, desc, '삭제', async () => {
    state[list] = state[list].filter((x) => x.id !== id);
    await commit(msg);
  });
}
const actions = {
  'add-car': () => formVehicle(),
  'edit-car': (id) => formVehicle(id),
  'pick-car': (id) => {
    if (id === carId()) return formVehicle(id);
    state.prefs.currentCarId = id;
    dbPut({ state });
    render();
  },
  share: formShare,
  'add-reading': () => formReading(),
  'add-item': () => formItem(),
  'edit-item': (id) => formItem(id),
  'edit-reading': (id) => formReading(id),
  'edit-record': (id) => formRecord(null, id),
  'edit-fuel': (id) => formFuel(id),
  'fuel-year': (y) => {
    fuelUi.year = y;
    paintFuelHistory('fuel-year', y);
  },
  'fuel-month': (k) => {
    const m = fuelMonths(ofCar('fuel')).list.find((x) => x.k === k);
    fuelUi.open.set(k, !m?.open);
    paintFuelHistory('fuel-month', k);
  },
  'fuel-all': (how) => {
    for (const m of fuelMonths(ofCar('fuel')).list) fuelUi.open.set(m.k, how === 'open');
    paintFuelHistory('fuel-all', '');
  },
  bg: (k) => {
    setBg(k);
    document.querySelectorAll('[data-action="bg"]').forEach((c) => {
      c.classList.toggle('on', c.dataset.id === k);
      c.setAttribute('aria-pressed', c.dataset.id === k);
    });
  },
  'add-record': (id) => formRecord(id),
  'add-fuel': () => formFuel(),
  localpay: formLocalPay,
  'fav-near': () => formNearby(),
  'fav-manage': () => formFavManage(),
  'fav-refresh': () => loadFavPrices(true),
  'fav-open': (id) => {
    const s = state.stations.find((x) => x.id === id);
    if (s) stationSheet(s);
  },
  stats: () => viewStats(),
  calendar: () => exportCalendar(),
  export: exportBackup,
  'import-file': importFile,
  'trip-start': startTrip,
  'trip-stop': () => stopTrip(true),
  'trip-cancel': () => confirmBox('주행 기록을 취소할까요?', '지금까지 기록한 경로가 저장되지 않습니다.', '기록 취소', () => stopTrip(false)),
  'view-trip': viewTripModal,
  'del-reading': (id) => {
    const r = state.readings.find((x) => x.id === id);
    confirmDelete('readings', id, '이 기록을 삭제할까요?', `${fmtD(r.date)}의 ${fmtKm(r.odometer)} km 기록이 삭제됩니다. 평균 주행은 즉시 다시 계산됩니다.`, '주행거리 기록을 삭제했습니다.');
  },
  'del-record': (id) => {
    const r = state.records.find((x) => x.id === id);
    confirmBox(`정비 기록 삭제: ${r.name}`, `${fmtD(r.date)}의 “${r.name}” 기록이 삭제됩니다. 이 기록으로 새로 시작된 주기는 그 전 기록 기준으로 돌아갑니다.`, '삭제', async () => {
      state.records = state.records.filter((x) => x.id !== id);
      if (r.itemId) rollItem(r.itemId, r);
      await commit('정비 기록을 삭제했습니다.');
    });
  },
  'del-fuel': (id) => {
    const f = state.fuel.find((x) => x.id === id);
    confirmDelete('fuel', id, `${fmtD(f.date)} 주유 기록을 삭제할까요?`, '주유 내역에서 지워지고 연비 계산에서도 빠집니다.', '주유 기록을 삭제했습니다.');
  },
  'del-trip': (id) => confirmDelete('trips', id, '이 주행을 삭제할까요?', '경로와 거리가 기록에서 삭제됩니다.', '주행 기록을 삭제했습니다.'),
};
document.addEventListener('click', (e) => {
  const go = e.target.closest('[data-tab-go]');
  if (go) return setTab(go.dataset.tabGo);
  const tb = e.target.closest('#tabbar [data-tab]');
  if (tb) return setTab(tb.dataset.tab);
  const el = e.target.closest('[data-action]');
  if (el && actions[el.dataset.action]) {
    e.preventDefault();
    actions[el.dataset.action](el.dataset.id, el);
  }
});
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[role="button"][data-action]')) {
    e.preventDefault();
    e.target.click();
  }
});
$('#settingsBtn').addEventListener('click', formSettings);
$('#syncDot').addEventListener('click', formShare);

// 자동 동기화: 앱이 보일 때, 인터넷이 다시 연결될 때, 열어 둔 동안 30초마다
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (rec.active) requestWake();
    scheduleSync(0);
  }
});
window.addEventListener('online', () => scheduleSync(0));
window.addEventListener('offline', () => {
  if (sync.householdId) {
    syncStatus = 'offline';
    renderSyncDot();
  }
});
setInterval(() => {
  if (document.visibilityState === 'visible') syncNow();
}, 30000);

// 다른 탭이 저장하면 이 탭도 저장된 내용을 다시 읽습니다(묵은 내용으로 덮어쓰지 않도록).
async function reloadFromDb() {
  const [saved, savedSync] = await Promise.all([dbGet('state'), dbGet('sync')]);
  if (saved) state = toV2(saved);
  sync = savedSync && savedSync.householdId ? { ...emptySync(), ...savedSync } : emptySync();
  ensureCar();
  snapshot = flatten(state);
  redraw();
}
if (tabChannel) {
  tabChannel.onmessage = async (e) => {
    const keys = e.data?.keys || [];
    // 이 탭이 동기화하는 중이면 끝난 뒤에 다시 읽습니다(받아 오던 내용이 섞이지 않도록).
    if (syncing && (keys.includes('state') || keys.includes('sync'))) {
      tabReloadLater = true;
      return;
    }
    try {
      if (keys.includes('session')) {
        const ss2 = await dbGet('session');
        session = ss2 && ss2.refresh_token ? ss2 : null;
      }
      if (!keys.includes('state') && !keys.includes('sync')) return renderSyncDot();
      const [saved, savedSync] = await Promise.all([dbGet('state'), dbGet('sync')]);
      if (saved) state = toV2(saved);
      sync = savedSync && savedSync.householdId ? { ...emptySync(), ...savedSync } : emptySync();
      ensureCar();
      snapshot = flatten(state);
      redraw();
    } catch (err) {
      console.warn('tab sync', err);
    }
  };
}

// 새 버전이 설치되면 바로 적용합니다. 입력 중이거나 경로를 기록 중이면 다음에 열 때 적용됩니다.
function watchUpdates() {
  if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded) return;
    if (modal.open || rec.active) {
      toast('새 버전이 준비됐습니다. 앱을 다시 열면 적용됩니다.');
      return;
    }
    reloaded = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {});
}

if (window.visualViewport) {
  const vv = window.visualViewport;
  const kb = () => document.documentElement.style.setProperty('--kb', Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) + 'px');
  vv.addEventListener('resize', kb);
  vv.addEventListener('scroll', kb);
}

// 예상하지 못한 오류가 나도 조용히 멈추지 않도록 알려 줍니다(같은 문구는 10초에 한 번만).
let lastErrAt = 0;
function reportError(err) {
  console.error(err);
  if (Date.now() - lastErrAt < 10000) return;
  lastErrAt = Date.now();
  try { toast('문제가 생겼습니다. 계속 이상하면 앱을 닫았다가 다시 열어 주세요.'); } catch (_) {}
}
window.addEventListener('error', (e) => reportError(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => reportError(e.reason));
function fatalScreen(err) {
  console.error(err);
  $('#main').innerHTML = `<section class="panel">${empty('화면을 그리지 못했습니다', '기록은 휴대폰에 그대로 있습니다. 다시 불러오기를 눌러 주세요. 계속되면 설정에서 백업을 내보낸 뒤 알려 주세요.')}<div class="btn-row" style="justify-content:center;margin-top:12px"><button class="btn primary" onclick="location.reload()">다시 불러오기</button></div></section>`;
}

// 비밀번호 재설정 메일의 링크로 들어온 경우: 주소의 #access_token=…&type=recovery 를 읽어 새 비밀번호를 받습니다.
async function handleAuthRedirect() {
  if (!location.hash || location.hash.length < 2) return;
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.get('access_token') && !h.get('error')) return;
  history.replaceState(null, '', location.pathname + location.search); // 주소창에서 토큰을 지움
  if (h.get('error')) {
    toast(/expired/i.test(h.get('error_description') || '') ? '링크가 만료되었습니다. 비밀번호 다시 정하기를 한 번 더 눌러 주세요.' : '링크를 처리하지 못했습니다. 다시 시도해 주세요.');
    return;
  }
  if (h.get('type') !== 'recovery') return;
  try {
    const r = await fetch(apiBase() + '/auth/v1/user', { headers: { apikey: CFG.supabaseAnonKey, Authorization: 'Bearer ' + h.get('access_token') } });
    const user = r.ok ? await r.json() : null;
    await setSession({ access_token: h.get('access_token'), refresh_token: h.get('refresh_token'), expires_in: Number(h.get('expires_in')) || 3600, user });
  } catch (_) {
    return toast('인터넷 연결을 확인한 뒤 메일의 링크를 다시 열어 주세요.');
  }
  openModal({
    title: '새 비밀번호 정하기',
    desc: `${session?.user?.email ?? ''} 계정의 새 비밀번호를 넣어 주세요.`,
    body: `${field('새 비밀번호', '<input name="password" type="password" autocomplete="new-password" minlength="6" placeholder="6자 이상">')}<label class="check"><input type="checkbox" id="showPw2"> 비밀번호 보이기</label>`,
    onOpen: (b) => $('#showPw2', b).addEventListener('change', (e) => (modalForm.elements.password.type = e.target.checked ? 'text' : 'password')),
    onSubmit: async (fd) => {
      const password = String(fd.get('password') || '');
      if (password.length < 6) return '비밀번호는 6자 이상으로 입력해 주세요.';
      try {
        const r = await fetch(apiBase() + '/auth/v1/user', {
          method: 'PUT',
          headers: { apikey: CFG.supabaseAnonKey, Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return `바꾸지 못했습니다: ${j.msg || j.message || r.status}`;
      } catch (_) {
        return '인터넷 연결을 확인해 주세요.';
      }
      toast('새 비밀번호로 바꿨습니다. 로그인된 상태입니다.');
      if (!sync.householdId) setTimeout(formShare, 300);
      else scheduleSync(0);
    },
  });
}

/* ───────────── 시작 ───────────── */
(async function init() {
  try {
    const [saved, savedSync, savedSession] = await Promise.all([dbGet('state'), dbGet('sync'), dbGet('session')]);
    if (saved) {
      state = toV2(saved);
      ensureCar();
      if (saved.version !== 2) await dbPut({ state }); // 1대용 이전 형식을 새 형식으로 옮겨 저장
    }
    if (savedSync && savedSync.householdId) {
      sync = { ...emptySync(), ...savedSync };
      // 이전 버전에서 올라온 경우: 기록별 서버 버전을 처음부터 다시 받아 둡니다.
      if (!savedSync.ver) sync.lastPull = null;
    }
    if (savedSession && savedSession.refresh_token) session = savedSession;
    snapshot = flatten(state);
    // 마지막 저장 이후 아직 표시되지 않은 변경이 있으면 스냅샷을 서버 기준으로 맞출 방법이 없으므로,
    // 미전송 목록(pending)은 그대로 두고 지금 상태를 기준으로 삼습니다.
  } catch (err) {
    console.error(err);
    $('#main').innerHTML = `<section class="panel">${empty('기록을 불러오지 못했습니다', '이 브라우저의 저장소를 열 수 없습니다. 사생활 보호(시크릿) 모드라면 일반 창에서 열어 주세요.')}</section>`;
    return;
  }
  const params = new URLSearchParams(location.search);
  tab = TABS.includes(params.get('tab')) ? params.get('tab') : 'home';
  try {
    render();
  } catch (err) {
    fatalScreen(err);
    return;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  recoverTripDraft().catch(reportError);
  if (configOk()) handleAuthRedirect().catch(reportError);
  if (car() && params.get('add') === '1') {
    if (tab === 'fuel') formFuel();
    else if (tab === 'mileage') formReading();
  }
  scheduleSync(0);
  watchUpdates();
})();
