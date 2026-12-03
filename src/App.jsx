import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import * as XLSX from "xlsx";
import { db, auth } from "./firebase.js";
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from "firebase/auth";
import { collection, doc, onSnapshot, addDoc, deleteDoc, updateDoc, setDoc, writeBatch, query, where, getDocs, deleteField } from "firebase/firestore";

/* ═══════════════════════════════════════════ Constants ═══════════════════════════════════════════ */
const THERAPISTS = [
  { id: "A", name: "王治療師", label: "王", color: "#C2563A" },
  { id: "B", name: "盧治療師", label: "盧", color: "#2E7D6F" },
  { id: "C", name: "蔡治療師", label: "蔡", color: "#5B6ABF" },
  { id: "D", name: "吳治療師", label: "吳", color: "#B8860B" },
  { id: "E", name: "東治療師", label: "東", color: "#ff69da" },
];
const TH_MAP = Object.fromEntries(THERAPISTS.map(t => [t.id, t]));
TH_MAP["X"] = { id: "X", name: "不指定", label: "?", color: "#8B7355" };
function thLabel(t) { return t?.label || t?.id || "?"; }
const DURATIONS = [15, 30, 45, 60];
const TREAT_TYPES = [
  { id: "manual", label: "徒手治療" },
  { id: "taping", label: "貼紮" },
  { id: "shockwave", label: "體外震波" },
  { id: "laser", label: "高能雷射" },
  { id: "swlaser", label: "震波雷射各半" },
];
const TREAT_MAP = Object.fromEntries(TREAT_TYPES.map(t => [t.id, t.label]));
// 特殊限定日：該日僅開放前台民眾預約指定治療項目（後台/現場人員不受限制）。
// 用法：{ "日期字串": ["允許的治療項目 id，見 TREAT_TYPES"] }
const SPECIAL_TREAT_ONLY_DAYS = {
  "2026-10-10": ["shockwave"], // 只開放體外震波，不開放徒手／貼紮／雷射／震波雷射各半
};
function specialTreatAllowList(ds) { return SPECIAL_TREAT_ONLY_DAYS[ds] || null; }
// 若該特殊日不含「徒手」，代表盧獨立時段（純徒手）當天也應對前台民眾關閉
function isFrontLuBlockedBySpecialDay(ds) { const allow = specialTreatAllowList(ds); return !!allow && !allow.includes("manual"); }
const ADMIN_EMAIL = "clinic@hapi.local";
const FN_URL = "https://asia-east1-clinic-booking-277e7.cloudfunctions.net/bookingApi";
async function callFn(action, body) {
  const r = await fetch(FN_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...body }) });
  return r.json();
}
const SLOT_START = "08:30", MORN_END = "12:00", AFT_START = "14:00", EVE_START = "18:00", SLOT_END = "21:30";
// Pre-computed minute values for constants (avoid repeated toM parsing)
const M_SLOT_START = 510, M_MORN_END = 720, M_AFT_START = 840, M_EVE_START = 1080, M_SLOT_END = 1290;

// 盧獨立時段
const LU_START = "14:00", LU_END = "20:45";
const M_LU_START = 840, M_LU_END = 1245;
const LU_COLOR = "#1A6B5A";

function genSlots(s, e) { const r = []; let c = toM(s); const end = toM(e); while (c < end) { r.push(fM(c)); c += 15; } return r; }
function genMainSlots() { const r = []; let c = toM(SLOT_START); while (c < toM(MORN_END)) { r.push(fM(c)); c += 15; } c = toM(AFT_START); while (c < toM(SLOT_END)) { r.push(fM(c)); c += 15; } return r; }
const SLOTS = genMainSlots();
const LU_SLOTS = genSlots(LU_START, LU_END);

function toM(t) { const [h, m] = t.split(":").map(Number); return h * 60 + m; }
function fM(m) { return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; }
function fd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function maskN(n) { if (!n || n.length < 2) return n || ""; if (n.length === 2) return n[0] + "O"; return n[0] + "O".repeat(n.length - 2) + n[n.length - 1]; }
function sortByDateTime(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : toM(a.time) - toM(b.time); }
function weekDates(base) { const d = new Date(base), day = d.getDay(); const mon = new Date(d); mon.setDate(d.getDate() - day + (day === 0 ? -6 : 1)); return Array.from({ length: 6 }, (_, i) => { const x = new Date(mon); x.setDate(mon.getDate() + i); return x; }); }
const WDAY = ["週一", "週二", "週三", "週四", "週五", "週六", "週日"];

// Saturday >= 12:00 (effectively 14:00+ since slots jump) is default-closed in admin views
function isSatAft(date, time) { return date.getDay() === 6 && toM(time) >= M_AFT_START; }
// Backend default-closed slots (same as front-end FIXED_CLOSED_TIMES + Sat aft)
function isAdminFixedClosed(date, time) {
  const dow = date.getDay();
  const m = toM(time);
  if (isSatAft(date, time)) return true; // Sat 14:00+
  const fixedSet = FIXED_CLOSED_TIMES[dow];
  if (fixedSet?.has(time)) return true;
  return false;
}
const FIXED_CLOSED_TIMES = {
  2: new Set(["09:30","09:45","11:00","11:15","14:30","14:45","15:30","15:45","19:00","19:15","20:30","20:45"]), // 週二
  3: new Set(["14:30","14:45","15:30","15:45"]),                                                                // 週三
  4: new Set(["09:30","09:45","11:00","11:15","14:30","14:45","15:30","15:45","19:00","19:15","20:30","20:45"]), // 週四
  5: new Set(["09:30","09:45","11:00","11:15","19:00","19:15","20:30","20:45"]),                               // 週五
};

/* ═══════════════════════════════════════════ Shifts ═══════════════════════════════════════════ */
const EMPTY_SHIFT = [];
function getShiftArr(tid, date, cs) { const k = `${tid}-${fd(date)}`; return cs[k] !== undefined ? cs[k] : EMPTY_SHIFT; }
function timePeriod(time) { const m = toM(time); if (m < M_MORN_END) return "m"; if (m < M_EVE_START) return "a"; return "e"; }
function getPeriodState(arr, pk) { if (arr.includes(pk)) return "on"; if (arr.includes(pk + "o")) return "off"; return null; }
function getPeriodStateAt(tid, date, time, cs) { const arr = getShiftArr(tid, date, cs); return getPeriodState(arr, timePeriod(time)); }
// 檢查某治療師在「連續一段時間」（例如 30 分鐘＝2格）內是否能連續服務，而不是只看開始那一刻的班表
// 回傳 "on"（整段都正常上班）｜"off"（整段都有排班但至少一段是班外，比照原本班外覆寫邏輯）｜null（有任一段完全沒排班，視為無法連續服務）
function getPeriodStateForRange(tid, date, time, dur, cs) {
  const n = Math.max(1, Math.round(dur / 15));
  const states = [];
  for (let i = 0; i < n; i++) states.push(getPeriodStateAt(tid, date, fM(toM(time) + i * 15), cs));
  if (states.some(s => !s)) return null;
  if (states.every(s => s === "on")) return "on";
  return "off";
}
function validRange(st, dur) { const s = toM(st); for (let i = 0; i < dur / 15; i++) { const m = s + i * 15; if (!((m >= M_SLOT_START && m < M_MORN_END) || (m >= M_AFT_START && m < M_SLOT_END))) return false; } return true; }
function luValidRange(st, dur) { const s = toM(st); for (let i = 0; i < dur / 15; i++) { const m = s + i * 15; if (m < M_LU_START || m >= M_LU_END) return false; } return true; }
// 盧獨立時段僅週一(1)、週二(2)、週四(4)；開放隔天～次月底
function luWeekDates(base) { const all = weekDates(base); return [all[0], all[1], all[3]]; }
function isLuDateOpen(ds) { const today = new Date(); const tom = new Date(today); tom.setDate(today.getDate() + 1); const nextMonthEnd = new Date(today.getFullYear(), today.getMonth() + 2, 0); return ds >= fd(tom) && ds <= fd(nextMonthEnd); }
// Next month and beyond is locked until the 25th of the current month
function isNextMonthLocked(ds) {
  const today = new Date();
  if (today.getDate() >= 25) return false; // 25+ → open
  const nextMonthStart = `${today.getFullYear()}-${String(today.getMonth() + 2).padStart(2, "0")}-01`;
  return ds >= nextMonthStart;
}
// Lu slots that are closed by default (can be overridden by luSlotCfg[key]=true to open)
// dow: 1=Mon,2=Tue,4=Thu
function isLuDefaultClosed(ds, time) {
  const dow = new Date(ds).getDay();
  const m = toM(time);
  if (dow === 0 || dow === 3 || dow === 5) return true; // Sun / Wed / Fri: fully closed
  if (dow === 6 && m >= M_AFT_START) return true; // Sat 14:00+
  if ((dow === 1 || dow === 2) && m >= toM("20:30")) return true; // Mon/Tue 20:30+
  if (dow === 4 && m >= toM("18:00")) return true; // Thu 18:00+
  return false;
}
function isLuSlotClosed(ds, time, luSlotCfg) {
  const k = `${ds}-${time}`;
  if (luSlotCfg[k] === true) return false; // explicitly opened
  if (luSlotCfg[k] === false) return true;  // explicitly closed
  return isLuDefaultClosed(ds, time);       // default rule
}

/* ═══════════════════════════════════════════ Conflicts ═══════════════════════════════════════════ */
function slotConflict(appts, ds, time, dur, exId, filterFn) {
  const st = toM(time);
  const dayAppts = appts.filter(a => a.id !== exId && a.date === ds && filterFn(a));
  for (let i = 0; i < dur / 15; i++) { const m = st + i * 15; if (dayAppts.some(a => { const as = toM(a.time); return m >= as && m < as + a.duration; })) return true; }
  return false;
}
function onDutySlotConflict(appts, ds, time, dur, exId) { return slotConflict(appts, ds, time, dur, exId, a => a.onDuty); }
function luSlotOccupied(appts, ds, time, dur, exId) { return slotConflict(appts, ds, time, dur, exId, () => true); }
function bufferConflictGeneric(appts, ds, time, dur, exId, filterFn) {
  const ns = toM(time), ne = ns + dur;
  return appts.some(a => {
    if (a.id === exId || a.date !== ds || !filterFn(a)) return false;
    const as = toM(a.time), ae = as + a.duration;
    // 這筆預約在候選時段「之前」：候選時段開始得太早 → 需間隔 = 這筆預約本身的時長
    if (ae > ns - a.duration && ae <= ns) return true;
    // 這筆預約在候選時段「之後」：候選時段結束得太晚 → 需間隔 = 這筆預約本身的時長
    if (ne <= as && ne > as - a.duration) return true;
    return false;
  });
}
function bufferConflict(appts, ds, time, dur, tid, exId) { return bufferConflictGeneric(appts, ds, time, dur, exId, a => a.therapist === tid); }
// 給定某個開始時間與時長，判斷「是否至少有一位治療師能連續、無緩衝衝突地服務整段時間」
// （admin 一律視為可用，因為後台本來就可以覆寫各種限制並二次確認）
function computeAnyAvailable(appts, ds, date, time, dur, cs, isAdmin) {
  if (isAdmin) return true;
  if (dur === 0) return true;
  const occ = onDutySlotConflict(appts, ds, time, dur, null);
  const overLimit = dur > 30;
  return THERAPISTS.some(t => {
    const st = getPeriodStateForRange(t.id, date, time, dur, cs);
    if (!st) return false;
    const isOff = st === "off";
    if (!isOff && overLimit) return false;
    if (isOff) return false;
    if (!isOff && occ) return false;
    if (bufferConflict(appts, ds, time, dur, t.id, null)) return false;
    return true;
  });
}
function luBufferConflict(appts, ds, time, dur, exId) {
  // 盧獨立時段：只有緊鄰的連續區塊達到 45 分鐘以上才需緩衝
  const ns = toM(time), ne = ns + dur;
  const dayA = appts.filter(a => a.id !== exId && a.date === ds);

  // 計算緊鄰在「前方」的連續佔用總時長
  let blockBefore = 0, cursor = ns;
  while (true) {
    const prev = dayA.find(a => toM(a.time) + a.duration === cursor);
    if (!prev) break;
    blockBefore += prev.duration;
    cursor = toM(prev.time);
  }

  // 計算緊鄰在「後方」的連續佔用總時長
  let blockAfter = 0; cursor = ne;
  while (true) {
    const next = dayA.find(a => toM(a.time) === cursor);
    if (!next) break;
    blockAfter += next.duration;
    cursor = toM(next.time) + next.duration;
  }

  return blockBefore >= 45 || blockAfter >= 45;
}

/* ═══════════════════════════════════════════ Demo data removed — using Firestore ═══════════════════════════════════════════ */

/* ═══════════════════════════════════════════ Multi-treat helpers ═══════════════════════════════════════════ */
function getApptTreats(a) { return a.treats || [a.treatType || "manual"]; }
function getApptManualDur(a) { if (a.manualDur !== undefined) return a.manualDur; return (a.treatType || "manual") === "manual" ? a.duration : 0; }
function getApptSwDoses(a) { return a.swDoses || (a.treatType === "shockwave" ? 1 : 0); }
function getApptLaserDoses(a) { return a.laserDoses || (a.treatType === "laser" ? 1 : 0); }
function getApptTreatLabel(a) {
  return getApptTreats(a).map(t => {
    const label = TREAT_MAP[t] || t;
    if (t === "shockwave") { const d = getApptSwDoses(a); return d > 1 ? `${label}×${d}` : label; }
    if (t === "laser") { const d = getApptLaserDoses(a); return d > 1 ? `${label}×${d}` : label; }
    return label;
  }).join("+");
}
function calcTreatDur(treats, mDur, swD, laserD) {
  let d = 0;
  if (treats.includes("manual")) d += mDur;
  if (treats.includes("taping")) d += 15;
  if (treats.includes("shockwave")) d += swD * 15;
  if (treats.includes("laser")) d += laserD * 15;
  if (treats.includes("swlaser")) d += 15;
  return d;
}

/* ═══════════════════════════════════════════ Shared UI ═══════════════════════════════════════════ */
function Modal({ open, onClose, children, title }) {
  if (!open) return null;
  return (<div style={{ position: "fixed", inset: 0, zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center" }}>
    <div onClick={onClose} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.35)", backdropFilter: "blur(2px)" }} />
    <div style={{ position: "relative", background: "#FFFDF5", borderRadius: 14, boxShadow: "0 24px 80px rgba(0,0,0,0.18)", padding: 26, maxWidth: 520, width: "94%", maxHeight: "90vh", overflowY: "auto", border: "1px solid #E8DCC8" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18 }}>
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "#3D2B1F", fontFamily: "'Noto Serif TC', serif" }}>{title}</h2>
        <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: "#8B7355" }}>✕</button>
      </div>{children}
    </div>
  </div>);
}
function AlertModal({ open, message, onClose }) {
  if (!open) return null;
  return (<div style={{ position: "fixed", inset: 0, zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center" }}>
    <div onClick={onClose} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.3)" }} />
    <div style={{ position: "relative", background: "#FFFDF5", borderRadius: 12, padding: "28px 32px", maxWidth: 360, width: "88%", boxShadow: "0 16px 60px rgba(0,0,0,0.2)", textAlign: "center" }}>
      <div style={{ fontSize: 36, marginBottom: 12 }}>⚠️</div>
      <p style={{ fontSize: 15, fontWeight: 600, color: "#3D2B1F", margin: "0 0 18px 0", lineHeight: 1.5 }}>{message}</p>
      <button onClick={onClose} style={{ padding: "9px 28px", borderRadius: 8, border: "none", background: "#C2563A", color: "white", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>確認</button>
    </div>
  </div>);
}
// Confirm modal with OK + Cancel
function ConfirmModal({ open, message, onOk, onCancel }) {
  if (!open) return null;
  return (<div style={{ position: "fixed", inset: 0, zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center" }}>
    <div onClick={onCancel} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.3)" }} />
    <div style={{ position: "relative", background: "#FFFDF5", borderRadius: 12, padding: "28px 32px", maxWidth: 380, width: "88%", boxShadow: "0 16px 60px rgba(0,0,0,0.2)", textAlign: "center" }}>
      <div style={{ fontSize: 36, marginBottom: 12 }}>⚠️</div>
      <p style={{ fontSize: 14, fontWeight: 600, color: "#3D2B1F", margin: "0 0 18px 0", lineHeight: 1.5 }}>{message}</p>
      <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
        <button onClick={onOk} style={{ padding: "9px 24px", borderRadius: 8, border: "none", background: "#C2563A", color: "white", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>仍要預約</button>
        <button onClick={onCancel} style={{ padding: "9px 24px", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>取消</button>
      </div>
    </div>
  </div>);
}
function NavCtrl({ selDate, setSelDate, viewMode, setViewMode, showDayView, extra }) {
  const nav = dir => setSelDate(d => {
    if (viewMode === "week") { const n = new Date(d); n.setDate(n.getDate() + dir * 7); return n; }
    // Day view: skip Sunday
    let n = new Date(d); n.setDate(n.getDate() + dir);
    if (n.getDay() === 0) n.setDate(n.getDate() + dir); // skip Sunday
    return n;
  });
  const [showCal, setShowCal] = useState(false);
  const [calYM, setCalYM] = useState(() => ({ y: selDate.getFullYear(), m: selDate.getMonth() }));

  const todayStr = fd(new Date());
  const calDim = new Date(calYM.y, calYM.m + 1, 0).getDate();
  const calFDow = new Date(calYM.y, calYM.m, 1).getDay(); // 0=Sun
  const calOffset = (calFDow + 6) % 7; // Mon-based

  return (<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
    <div style={{ display: "flex", alignItems: "center", gap: 5, position: "relative" }}>
      <button onClick={() => nav(-1)} style={navBtn}>◀</button>
      <div onClick={() => { setCalYM({ y: selDate.getFullYear(), m: selDate.getMonth() }); setShowCal(v => !v); }}
        style={{ padding: "5px 12px", background: "#FFFDF5", borderRadius: 6, border: "1px solid #D4C5A9", fontWeight: 700, color: "#3D2B1F", fontSize: 12, minWidth: 140, textAlign: "center", cursor: "pointer", userSelect: "none" }}>
        {viewMode === "week" ? (() => { const w = weekDates(selDate); return `${w[0].getMonth() + 1}/${w[0].getDate()} — ${w[5].getMonth() + 1}/${w[5].getDate()}`; })()
          : `${selDate.getFullYear()}/${selDate.getMonth() + 1}/${selDate.getDate()} ${WDAY[(selDate.getDay() + 6) % 7]}`}
        <span style={{ marginLeft: 5, fontSize: 10, color: "#8B7355" }}>▾</span>
      </div>
      <button onClick={() => nav(1)} style={navBtn}>▶</button>
      <button onClick={() => setSelDate(new Date())} style={{ ...navBtn, color: "#C2563A", fontWeight: 600, fontSize: 11 }}>今天</button>
      {showDayView && [{ k: "day", l: "日" }, { k: "week", l: "週" }].map(v => (
        <button key={v.k} onClick={() => setViewMode(v.k)} style={{ padding: "5px 12px", borderRadius: 6, border: `1.5px solid ${viewMode === v.k ? "#C2563A" : "#D4C5A9"}`, background: viewMode === v.k ? "#FFF0EB" : "#FFFDF5", color: viewMode === v.k ? "#C2563A" : "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>{v.l}</button>
      ))}{extra}
      {showCal && (<>
        <div onClick={() => setShowCal(false)} style={{ position: "fixed", inset: 0, zIndex: 900 }} />
        <div style={{ position: "absolute", top: "100%", left: 0, zIndex: 1000, marginTop: 4, background: "#FFFDF5", border: "1.5px solid #D4C5A9", borderRadius: 10, boxShadow: "0 8px 32px rgba(0,0,0,0.14)", padding: 12, minWidth: 230 }}>
          {/* Month nav */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <button onClick={() => setCalYM(p => { const m = p.m === 0 ? 11 : p.m - 1; const y = p.m === 0 ? p.y - 1 : p.y; return { y, m }; })} style={{ ...navBtn, padding: "2px 8px", fontSize: 13 }}>◀</button>
            <span style={{ fontWeight: 700, fontSize: 13, color: "#3D2B1F" }}>{calYM.y} 年 {calYM.m + 1} 月</span>
            <button onClick={() => setCalYM(p => { const m = p.m === 11 ? 0 : p.m + 1; const y = p.m === 11 ? p.y + 1 : p.y; return { y, m }; })} style={{ ...navBtn, padding: "2px 8px", fontSize: 13 }}>▶</button>
          </div>
          {/* Day headers */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2, marginBottom: 4 }}>
            {["一","二","三","四","五","六","日"].map(d => <div key={d} style={{ textAlign: "center", fontSize: 10, color: "#8B7355", fontWeight: 600 }}>{d}</div>)}
          </div>
          {/* Days */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2 }}>
            {Array.from({ length: calOffset }, (_, i) => <div key={`e${i}`} />)}
            {Array.from({ length: calDim }, (_, i) => {
              const day = i + 1;
              const ds2 = `${calYM.y}-${String(calYM.m + 1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
              const isToday = ds2 === todayStr;
              const isSel = ds2 === fd(selDate);
              const dow = (calOffset + i) % 7; // 0=Mon…6=Sun
              const isSun = dow === 6; // Mon-based: 6=Sun
              return (<button key={day} onClick={() => { if (isSun) return; const d = new Date(calYM.y, calYM.m, day); setSelDate(d); setShowCal(false); }}
                style={{ padding: "4px 0", textAlign: "center", borderRadius: 5, border: isSel ? "2px solid #C2563A" : "none", background: isSel ? "#FFF0EB" : isToday ? "#F5EDDC" : "transparent", color: isSun ? "#C4B49A" : isSel ? "#C2563A" : dow >= 5 ? "#C2563A" : "#3D2B1F", fontWeight: isSel || isToday ? 700 : 400, fontSize: 12, cursor: isSun ? "default" : "pointer", fontFamily: "'Noto Sans TC', sans-serif", opacity: isSun ? 0.35 : 1 }}>{day}</button>);
            })}
          </div>
        </div>
      </>)}
    </div>
  </div>);
}
const navBtn = { padding: "5px 10px", borderRadius: 6, border: "1px solid #D4C5A9", background: "#FFFDF5", cursor: "pointer", fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" };
const inp = { width: "100%", padding: "8px 11px", borderRadius: 7, border: "1.5px solid #D4C5A9", fontSize: 13, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", boxSizing: "border-box", outline: "none" };
const lbl = { display: "block", marginBottom: 4, fontSize: 11, fontWeight: 600, color: "#5A4A3A" };
const actionBtn = { flex: 1, padding: 9, borderRadius: 7, cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" };

/* ═══════════════════════════════════════════ Main Booking Form ═══════════════════════════════════════════ */
function BookingForm({ date, time, appts, onBook, onClose, isAdmin, cs, mainSlotCfg, addExtra, patientDB = [] }) {
  const [patient, setPatient] = useState(""); const [bday, setBday] = useState(""); const [idNum, setIdNum] = useState("");
  const [chartNum, setChartNum] = useState("");
  const [note, setNote] = useState("");
  const [dbPicker, setDbPicker] = useState(null); // null | [{chartNum,name,birthday,idNum}]

  // Auto-fill from patientDB
  const dbSearch = (field, val) => {
    if (!isAdmin || !patientDB.length || !val.trim()) return;
    const v = val.trim();
    let matches = [];
    if (field === "chartNum") matches = patientDB.filter(p => p.chartNum === String(parseInt(v)||0));
    else if (field === "name") matches = patientDB.filter(p => p.name.includes(v));
    else if (field === "bday") matches = patientDB.filter(p => p.birthday === fmtBdayInput(v));
    else if (field === "idNum") matches = patientDB.filter(p => p.idNum === v.toUpperCase());
    if (matches.length === 1) applyDBRow(matches[0]);
    else if (matches.length > 1) setDbPicker(matches);
  };
  const applyDBRow = (row) => {
    setPatient(row.name);
    setChartNum(row.chartNum);
    setBday(row.birthday);
    setIdNum(row.idNum);
    setDbPicker(null);
  };
  const [selTreats, setSelTreats] = useState([]);
  const [manualDur, setManualDur] = useState(15);
  const [swDoses, setSwDoses] = useState(1);
  const [laserDoses, setLaserDoses] = useState(1);
  const [selTh, setSelTh] = useState(""); const [selfRef, setSelfRef] = useState(false); const [err, setErr] = useState("");
  const [confirmData, setConfirmData] = useState(null);
  const [preConfirm, setPreConfirm] = useState(null); // front-end booking preview
  const [saved, setSaved] = useState(false); // success screen
  const [submitting, setSubmitting] = useState(false); // 送出中 loading
  const ds = fd(date);
  const specialAllow = specialTreatAllowList(ds);

  const toggleTreat = (id) => { setSelTreats(prev => prev.includes(id) ? prev.filter(t => t !== id) : [...prev, id]); setSelTh(""); setErr(""); };
  const totalDur = useMemo(() => calcTreatDur(selTreats, manualDur, swDoses, laserDoses), [selTreats, manualDur, swDoses, laserDoses]);
  const overOnDutyLimit = totalDur > 30;

  const slotClosed = useMemo(() => {
    if (isAdmin || totalDur === 0) return false;
    for (let i = 0; i < totalDur / 15; i++) {
      const t = fM(toM(time) + i * 15);
      // Manually closed by admin
      if (mainSlotCfg[`${ds}-${t}`] === false) return true;
      // System default closed (FIXED_CLOSED_TIMES) — only if not overridden open
      if (mainSlotCfg[`${ds}-${t}`] !== true) {
        if (isSatAft(date, t) || (FIXED_CLOSED_TIMES[date.getDay()]?.has(t))) return true;
      }
    }
    return false;
  }, [ds, time, totalDur, mainSlotCfg, isAdmin, date]);

  const onDutyOccupied = useMemo(() => totalDur > 0 ? onDutySlotConflict(appts, ds, time, totalDur, null) : false, [appts, ds, time, totalDur]);

  const availList = useMemo(() => THERAPISTS.map(t => {
    const st = addExtra ? getPeriodStateAt(t.id, date, time, cs) : getPeriodStateForRange(t.id, date, time, totalDur || 15, cs);
    if (!st) return { ...t, available: false, adminOverride: false, reason: "無班", isOff: false };
    if (addExtra) {
      const isOff = st === "off";
      const hasBuf = totalDur > 0 ? bufferConflict(appts, ds, time, totalDur, t.id, null) : false;
      const hasExisting = appts.some(a => a.date === ds && a.therapist === t.id && toM(time) >= toM(a.time) && toM(time) < toM(a.time) + a.duration);
      const warns = [];
      if (hasExisting) warns.push("已有患者");
      if (hasBuf) warns.push("需緩衝");
      if (!isOff && onDutyOccupied) warns.push("班內已佔");
      return { ...t, available: true, adminOverride: warns.length > 0, warn: warns.join("·"), isOff };
    }
    const isOff = st === "off";
    // On-duty 2-slot limit (non-admin)
    if (!isOff && overOnDutyLimit && !isAdmin) return { ...t, available: false, adminOverride: false, reason: "超過2格", isOff: false };
    if (st === "off" && !isAdmin) return { ...t, available: false, adminOverride: false, reason: "班外", isOff: true };
    const hasBuf = totalDur > 0 ? bufferConflict(appts, ds, time, totalDur, t.id, null) : false;
    const hasSlotConf = !isOff && onDutyOccupied;
    if (isAdmin) {
      const warns = [];
      if (!isOff && overOnDutyLimit) warns.push("超過2格");
      if (hasSlotConf) warns.push("時段已佔");
      if (hasBuf) warns.push("需緩衝");
      if (warns.length > 0) return { ...t, available: true, adminOverride: true, warn: warns.join("·"), isOff };
      return { ...t, available: true, adminOverride: false, isOff };
    } else {
      if (hasSlotConf) return { ...t, available: false, adminOverride: false, reason: "時段已佔", isOff: false };
      if (hasBuf) return { ...t, available: false, adminOverride: false, reason: "需緩衝", isOff };
      return { ...t, available: true, adminOverride: false, isOff };
    }
  }), [date, time, totalDur, appts, ds, cs, isAdmin, onDutyOccupied, addExtra, overOnDutyLimit]);

  // 11:45／21:15 是上午／全天的最末一格，30 分鐘治療會跨到 12:00／21:45，根本超出營業時段範圍（不是業務規則、
  // 是時段表本身就不存在這個組合），所以不管前台後台一律阻擋，不走「可被 admin 覆寫」那一套
  const isLastSlotOverflow = totalDur === 30 && (time === "11:45" || time === "21:15");
  // "不指定"：以前只看「時段有沒有被整段佔用、有沒有超過班內上限」，完全沒檢查是否真的有「某一位」治療師
  // 能連續、無緩衝衝突地服務整段時間，等於是一個沒有實際把關的後門。現在改成：至少要有一位治療師
  // 真的符合 availList 的可約條件，「不指定」才算可用（admin 後台維持可覆寫）。
  const unspecAvail = (!overOnDutyLimit && !onDutyOccupied && availList.some(t => t.available)) || isAdmin;
  const anyAvail = !slotClosed && (availList.some(t => t.available) || (!addExtra && unspecAvail));
  // 判斷「此時段無法預約」是不是出在「下半段15分鐘」：如果只約前15分鐘其實可以（第一格沒被關閉、也有人能服務），
  // 但整段30分鐘不行（不管原因是第二格被管理員關閉、系統預設關閉、被佔用、沒排班、還是緩衝衝突），
  // 就代表問題出在下半段
  const secondHalfBlockedOnly = useMemo(() => {
    if (isAdmin || totalDur !== 30) return false;
    const firstClosed = mainSlotCfg[`${ds}-${time}`] === false
      || (mainSlotCfg[`${ds}-${time}`] !== true && (isSatAft(date, time) || FIXED_CLOSED_TIMES[date.getDay()]?.has(time)));
    if (firstClosed) return false; // 第一格本身就有問題，不算「只有下半段」
    if (!computeAnyAvailable(appts, ds, date, time, 15, cs, false)) return false; // 第一格根本沒人能服務
    return slotClosed || !anyAvail;
  }, [isAdmin, totalDur, slotClosed, anyAvail, appts, ds, date, time, cs, mainSlotCfg]);
  const selInfo = selTh === "X" ? null : availList.find(t => t.id === selTh);
  // 前台預約完成後的報到提醒：預約實際占用的 15 分鐘格只要碰到 11:30／11:45 或 21:00／21:15，就提醒提前報到。
  // 例如從 11:15 進入、連約兩格（11:15＋11:30）也會提醒；只有 11:15 單格則不會。
  const arriveNotice = useMemo(() => {
    if (isAdmin || addExtra || !totalDur) return "";
    const covered = [];
    for (let m = toM(time); m < toM(time) + totalDur; m += 15) covered.push(m);
    if (covered.some(m => m === toM("11:30") || m === toM("11:45"))) return "提醒您，請提前於11:00前報到，以便先復健再做自費治療喔";
    if (covered.some(m => m === toM("21:00") || m === toM("21:15"))) return "提醒您，請提前於20:30前報到，以便先復健再做自費治療喔";
    return "";
  }, [isAdmin, addExtra, time, totalDur]);

  const finalBook = async (data) => {
    if (!isAdmin) {
      setSubmitting(true);
      try {
        await onBook(data);
        setSaved(true);
      } catch (e) {
        // 錯誤已由 onBook 內部顯示 alertMsg，這裡不再重複提示
      } finally {
        setSubmitting(false);
      }
      return;
    }
    onBook(data);
    onClose();
  };
  const doBook = (data) => finalBook(data);

  const submit = () => {
    if (!patient.trim()) { setErr("請輸入患者姓名"); return; }
    if (isAdmin && !chartNum.trim()) { setErr("請輸入病歷號"); return; }
    if (!isAdmin && !isValidBdayFront(bday.trim())) { setErr("請輸入生日（民國年月日，六碼或七碼；民國100年後出生為七碼，如 1000515）"); return; }
    if (selTreats.length === 0) { setErr("請選擇至少一項治療項目"); return; }
    if (!isAdmin && specialAllow && selTreats.some(t => !specialAllow.includes(t))) { setErr(`本日僅開放${specialAllow.map(id => TREAT_MAP[id]).join("、")}預約`); return; }
    if (!selTh) { setErr("請選擇治療師"); return; }
    // 同日重複預約檢查已改由伺服器端（createBooking Cloud Function）執行
    if (!validRange(time, totalDur)) { setErr(isLastSlotOverflow ? "此為最末時段只能提供15分鐘治療" : "超出營業時間"); return; }
    const isUnspecified = selTh === "X";
    const onDuty = isUnspecified ? true : !selInfo?.isOff;
    if (onDuty && overOnDutyLimit && !isAdmin) { setErr("班內治療最多占用 2 格（30 分鐘）"); return; }
    const apptData = { id: Date.now(), date: ds, time, duration: totalDur, therapist: selTh, patient: patient.trim(), birthday: bday.trim(), idNum: idNum.trim(), chartNum: chartNum.trim(), onDuty, selfRef, note: note.trim(),
      treats: selTreats, manualDur: selTreats.includes("manual") ? manualDur : 0, swDoses: selTreats.includes("shockwave") ? swDoses : 0, laserDoses: selTreats.includes("laser") ? laserDoses : 0 };

    if (isAdmin && !isUnspecified && selInfo?.adminOverride) {
      const warnings = [];
      if (selInfo.warn.includes("超過2格")) warnings.push("超過班內 2 格上限");
      if (selInfo.warn.includes("時段已佔")) warnings.push("此時段已有其他班內治療師");
      if (selInfo.warn.includes("需緩衝")) warnings.push("違反同治療師 15 分鐘緩衝規定");
      setConfirmData({ message: warnings.join("，且") + "，確定仍要預約嗎？", apptData });
      return;
    }
    if (!isAdmin) {
      // Build preview text
      const d = date;
      const wdLabel = ["日","一","二","三","四","五","六"][d.getDay()];
      const thName = selTh === "X" ? "不指定治療師" : (TH_MAP[selTh]?.name || selTh);
      const treatLabel = getApptTreatLabel(apptData);
      setPreConfirm({ apptData, preview: `將為您預約 ${d.getMonth()+1}月${d.getDate()}日（星期${wdLabel}）${time} ${treatLabel} ${thName}` });
      return;
    }
    doBook(apptData);
  };

  const thBtnStyle = (sel2, color, avail) => ({
    padding: "6px 12px", borderRadius: 7, cursor: avail ? "pointer" : "not-allowed",
    border: sel2 ? `2px solid ${color}` : "1.5px solid #D4C5A9",
    background: sel2 ? `${color}18` : avail ? "#FFFDF5" : "#EEE9DF",
    color: avail ? (sel2 ? color : "#5A4A3A") : "#B5A898",
    fontWeight: sel2 ? 700 : 500, fontSize: 11, opacity: avail ? 1 : 0.5,
    fontFamily: "'Noto Sans TC', sans-serif",
  });
  const treatBtnStyle = (sel2) => ({
    flex: 1, padding: "7px 0", borderRadius: 7, cursor: "pointer", fontSize: 12,
    border: sel2 ? "2px solid #C2563A" : "1.5px solid #D4C5A9",
    background: sel2 ? "#FFF0EB" : "#FFFDF5",
    color: sel2 ? "#C2563A" : "#5A4A3A",
    fontWeight: sel2 ? 700 : 500, fontFamily: "'Noto Sans TC', sans-serif",
  });
  const subBtnStyle = (sel2) => ({
    flex: 1, padding: "6px 0", borderRadius: 6, cursor: "pointer", fontSize: 11,
    border: sel2 ? "2px solid #C2563A" : "1.5px solid #D4C5A9",
    background: sel2 ? "#FFF0EB" : "#FFFDF5",
    color: sel2 ? "#C2563A" : "#5A4A3A",
    fontWeight: sel2 ? 700 : 500, fontFamily: "'Noto Sans TC', sans-serif",
  });

  return (<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
    {!isAdmin && !addExtra && <div style={{ fontSize: 11, color: "#8B7355", lineHeight: 1.6, marginTop: -6 }}>為維護治療品質，有許多內規限制，如預約上限30分鐘、同治療師需緩衝等。若無法按確認按鈕，通常是違反規則，請更改治療師或更改時段即可。</div>}
    <div style={{ background: "#F5EDDC", borderRadius: 7, padding: "8px 12px", display: "flex", gap: 14, fontSize: 12, color: "#5A4A3A" }}><span>📅 {ds}</span><span>🕐 {time}</span></div>
    <div><label style={lbl}>患者姓名 *</label><input value={patient} onChange={e => setPatient(e.target.value)} onBlur={e => isAdmin && dbSearch("name", e.target.value)} style={inp} placeholder="請輸入全名" /></div>
    {isAdmin && <div><label style={lbl}>病歷號 *</label><input value={chartNum} onChange={e => setChartNum(e.target.value)} onBlur={e => dbSearch("chartNum", e.target.value)} style={inp} placeholder="請輸入病歷號" /></div>}
    {isAdmin && <div><label style={lbl}>生日（民國年月日，六碼或七碼，選填）</label><input value={bday} onChange={e => setBday(fmtBdayInput(e.target.value))} onBlur={e => dbSearch("bday", e.target.value)} style={inp} placeholder="如 800515 或 1000515" maxLength={7} /></div>}
    {!isAdmin && <div><label style={lbl}>生日（民國年月日，六碼或七碼）*</label><input value={bday} onChange={e => setBday(fmtBdayInput(e.target.value))} style={inp} placeholder="如 800515 或 1000515" maxLength={7} /></div>}
    {!isAdmin && <div><label style={lbl}>病歷號（選填）</label><input value={chartNum} onChange={e => setChartNum(e.target.value)} style={inp} placeholder="若有病歷號請填入" /></div>}
    {/* Patient DB picker */}
    {dbPicker && <div style={{ position: "fixed", inset: 0, zIndex: 3000, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }} onClick={() => setDbPicker(null)}>
      <div style={{ background: "white", borderRadius: 12, padding: 20, maxWidth: 380, width: "100%", fontFamily: "'Noto Sans TC', sans-serif", maxHeight: 400, overflow: "auto" }} onClick={e => e.stopPropagation()}>
        <div style={{ fontWeight: 700, fontSize: 14, color: "#3D2B1F", marginBottom: 12 }}>找到 {dbPicker.length} 筆符合患者，請選擇：</div>
        {dbPicker.slice(0, 20).map((row, i) => (<button key={i} onClick={() => applyDBRow(row)} style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 14px", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", marginBottom: 6, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif", fontSize: 13 }}>
          <strong>#{row.chartNum}</strong> {row.name} <span style={{ color: "#8B7355", marginLeft: 8, fontSize: 12 }}>生日 {row.birthday} · {row.idNum}</span>
        </button>))}
        {dbPicker.length > 20 && <div style={{ fontSize: 12, color: "#8B7355", marginBottom: 8 }}>僅顯示前 20 筆，請輸入更精確的條件</div>}
        <button onClick={() => setDbPicker(null)} style={{ marginTop: 4, padding: "8px 0", width: "100%", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#8B7355", cursor: "pointer", fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>取消</button>
      </div>
    </div>}

    {!isAdmin && specialAllow && <div style={{ background: "#FFF0EB", border: "1.5px solid #C2563A", borderRadius: 7, padding: "8px 12px", fontSize: 12, color: "#C2563A", fontWeight: 600 }}>📢 {ds} 當日僅開放{specialAllow.map(id => TREAT_MAP[id]).join("、")}預約，恕不開放其他項目，敬請見諒。</div>}
    <div><label style={lbl}>治療項目（可複選）</label>
      <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
        {TREAT_TYPES.filter(tt => (isAdmin || tt.id !== "taping") && (isAdmin || !specialAllow || specialAllow.includes(tt.id))).map(tt => (<button key={tt.id} onClick={() => toggleTreat(tt.id)} style={treatBtnStyle(selTreats.includes(tt.id))}>{tt.label}</button>))}
      </div>
    </div>

    {selTreats.includes("manual") && <div><label style={lbl}>徒手治療時長</label>
      <div style={{ display: "flex", gap: 5 }}>
        {DURATIONS.filter(d => isAdmin || selTreats.includes("manual") ? (isAdmin ? true : d <= 30) : true).map(d => (<button key={d} onClick={() => { setManualDur(d); setSelTh(""); setErr(""); }} style={subBtnStyle(manualDur === d)}>{d} 分</button>))}
      </div>
    </div>}

    {selTreats.includes("shockwave") && <div><label style={lbl}>體外震波份數</label>
      <div style={{ display: "flex", gap: 5 }}>
        {[1, 2].map(n => (<button key={n} onClick={() => { setSwDoses(n); setSelTh(""); setErr(""); }} style={subBtnStyle(swDoses === n)}>{n} 份（{n * 15}分）</button>))}
      </div>
    </div>}

    {selTreats.includes("laser") && <div><label style={lbl}>高能雷射份數</label>
      <div style={{ display: "flex", gap: 5 }}>
        {[1, 2].map(n => (<button key={n} onClick={() => { setLaserDoses(n); setSelTh(""); setErr(""); }} style={subBtnStyle(laserDoses === n)}>{n} 份（{n * 15}分）</button>))}
      </div>
    </div>}

    {selTreats.length > 0 && <div style={{ padding: "6px 10px", background: overOnDutyLimit ? "#FFF5F2" : "#F0F8F0", borderRadius: 7, fontSize: 12, border: `1px solid ${overOnDutyLimit ? "#E8C8C0" : "#C0E0D0"}`, color: overOnDutyLimit ? "#C2563A" : "#2E7D6F" }}>
      占用 {totalDur / 15} 格（{totalDur} 分鐘）{overOnDutyLimit && " ⚠️ 超過班內上限 2 格"}
    </div>}

    <div><label style={lbl}>選擇治療師</label>
      {selTreats.length === 0 ? <div style={{ padding: 8, background: "#FFF8E6", borderRadius: 7, fontSize: 11, color: "#B8860B", border: "1px solid #E8DCC0" }}>請先選擇治療項目</div>
      : isLastSlotOverflow ? <div style={{ padding: 8, background: "#FFF5F2", borderRadius: 7, fontSize: 11, color: "#C2563A", border: "1px solid #E8C8C0" }}>此為最末時段只能提供15分鐘治療</div>
      : secondHalfBlockedOnly ? <div style={{ padding: 8, background: "#FFF5F2", borderRadius: 7, fontSize: 11, color: "#C2563A", border: "1px solid #E8C8C0" }}>很抱歉，此時段只能安排15分鐘治療，如需30分鐘，請選擇其他時段</div>
      : slotClosed ? <div style={{ padding: 8, background: "#FFF5F2", borderRadius: 7, fontSize: 11, color: "#C2563A", border: "1px solid #E8C8C0" }}>此時段未開放預約</div>
      : !anyAvail && !isAdmin ? <div style={{ padding: 8, background: "#FFF5F2", borderRadius: 7, fontSize: 11, color: "#C2563A", border: "1px solid #E8C8C0" }}>此時段無可預約的治療師</div>
      : <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
          {availList.map(t => { const sel2 = selTh === t.id; return (
            <button key={t.id} disabled={!t.available} onClick={() => { setSelTh(t.id); setErr(""); }} style={thBtnStyle(sel2, t.color, t.available)}>
              {t.name}
              {t.available && t.isOff && <span style={{ display: "block", fontSize: 8, color: "#C2563A" }}>班外</span>}
              {t.available && t.adminOverride && <span style={{ display: "block", fontSize: 8, color: "#B8860B" }}>⚠ {t.warn}</span>}
              {!t.available && <span style={{ display: "block", fontSize: 8, color: "#B5A898" }}>{t.reason}</span>}
            </button>
          ); })}
          {!addExtra && <button onClick={() => { if (unspecAvail) { setSelTh("X"); setErr(""); } }}
            disabled={!unspecAvail}
            style={thBtnStyle(selTh === "X", "#8B7355", unspecAvail)}>
            不指定
            {!unspecAvail && <span style={{ display: "block", fontSize: 8, color: "#B5A898" }}>超過2格</span>}
          </button>}
        </div>}
    </div>

    {isAdmin && <div><label style={lbl}>自轉／非自轉</label><div style={{ display: "flex", gap: 5 }}>{[{ v: true, l: "自轉" }, { v: false, l: "非自轉" }].map(o => (<button key={String(o.v)} onClick={() => setSelfRef(o.v)} style={{ flex: 1, padding: "7px 0", borderRadius: 7, cursor: "pointer", fontSize: 12, border: selfRef === o.v ? "2px solid #5B6ABF" : "1.5px solid #D4C5A9", background: selfRef === o.v ? "#EEEEFF" : "#FFFDF5", color: selfRef === o.v ? "#5B6ABF" : "#5A4A3A", fontWeight: selfRef === o.v ? 700 : 500, fontFamily: "'Noto Sans TC', sans-serif" }}>{o.l}</button>))}</div></div>}
    <div><label style={lbl}>附註（選填）</label><input value={note} onChange={e => setNote(e.target.value)} style={inp} placeholder="可填寫特殊需求或備忘" /></div>
    {err && <div style={{ color: "#C2563A", fontSize: 11, background: "#FFF0EB", padding: "5px 9px", borderRadius: 5 }}>{err}</div>}
    <button onClick={submit} disabled={(!anyAvail && !isAdmin) || isLastSlotOverflow} style={{ padding: 11, borderRadius: 9, border: "none", cursor: ((anyAvail || isAdmin) && !isLastSlotOverflow) ? "pointer" : "not-allowed", background: ((anyAvail || isAdmin) && !isLastSlotOverflow) ? "linear-gradient(135deg, #C2563A, #A8432B)" : "#CCBFB0", color: "white", fontSize: 14, fontWeight: 700, fontFamily: "'Noto Sans TC', sans-serif" }}>確認預約</button>
    <ConfirmModal open={!!confirmData} message={confirmData?.message || ""} onOk={() => { doBook(confirmData.apptData); setConfirmData(null); }} onCancel={() => setConfirmData(null)} />
    {/* Front-end pre-confirm modal */}
    {preConfirm && !isAdmin && (<div style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ background: "white", borderRadius: 14, padding: 28, maxWidth: 360, width: "100%", fontFamily: "'Noto Sans TC', sans-serif", boxShadow: "0 16px 48px rgba(0,0,0,0.2)" }}>
        {submitting ? (<div style={{ textAlign: "center", padding: "12px 0" }}>
          <div style={{ fontSize: 40, marginBottom: 12, animation: "spin 1s linear infinite" }}>⏳</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: "#3D2B1F" }}>送出中，請稍待…</div>
          <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
        </div>) : (<>
          <div style={{ fontSize: 16, fontWeight: 700, color: "#3D2B1F", marginBottom: 16, lineHeight: 1.6 }}>{preConfirm.preview}</div>
          <div style={{ fontSize: 13, color: "#8B7355", marginBottom: 20 }}>請確認以上資訊是否正確，確認後將完成預約。</div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={async () => { await doBook(preConfirm.apptData); setPreConfirm(null); }} style={{ flex: 1, padding: "12px 0", borderRadius: 9, border: "none", background: "linear-gradient(135deg, #C2563A, #A8432B)", color: "white", fontSize: 15, fontWeight: 700, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>✓ 確認預約</button>
            <button onClick={() => setPreConfirm(null)} style={{ flex: 1, padding: "12px 0", borderRadius: 9, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", fontSize: 15, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>返回修改</button>
          </div>
        </>)}
      </div>
    </div>)}
    {/* Success screen */}
    {saved && !isAdmin && (<div style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ background: "white", borderRadius: 14, padding: 32, maxWidth: 340, width: "100%", fontFamily: "'Noto Sans TC', sans-serif", textAlign: "center", boxShadow: "0 16px 48px rgba(0,0,0,0.2)" }}>
        <div style={{ fontSize: 52, marginBottom: 12 }}>✅</div>
        <div style={{ fontSize: 18, fontWeight: 700, color: "#2E7D6F", marginBottom: 10 }}>預約完成！</div>
        <div style={{ fontSize: 13, color: "#5A4A3A", lineHeight: 1.7, marginBottom: 24 }}>請至「查詢及取消」頁面輸入病歷號，確認預約是否成功。</div>
        {arriveNotice && <div style={{ fontSize: 14, fontWeight: 700, color: "#C2563A", background: "#FFF0EB", border: "1.5px solid #C2563A", borderRadius: 8, padding: "10px 12px", lineHeight: 1.6, margin: "-8px 0 20px" }}>⏰ {arriveNotice}</div>}
        <button onClick={onClose} style={{ width: "100%", padding: "12px 0", borderRadius: 9, border: "none", background: "linear-gradient(135deg, #2E7D6F, #1A5A4A)", color: "white", fontSize: 15, fontWeight: 700, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>關閉</button>
      </div>
    </div>)}

  </div>);
}

/* ═══════════════════════════════════════════ 盧老師 Booking Form ═══════════════════════════════════════════ */
function LuBookingForm({ date, time, appts, onBook, onClose, isAdmin, luSlotCfg, patientDB = [] }) {
  const [patient, setPatient] = useState(""); const [bday, setBday] = useState(""); const [idNum, setIdNum] = useState("");
  const [chartNum, setChartNum] = useState("");
  const [note, setNote] = useState("");
  const [dur, setDur] = useState(15);
  const [selfRef, setSelfRef] = useState(false);
  const [err, setErr] = useState(""); const [confirmBuf, setConfirmBuf] = useState(null);
  const [dbPicker, setDbPicker] = useState(null);

  const dbSearch = (field, val) => {
    if (!isAdmin || !patientDB.length || !val.trim()) return;
    const v = val.trim();
    let matches = [];
    if (field === "chartNum") matches = patientDB.filter(p => p.chartNum === String(parseInt(v)||0));
    else if (field === "name") matches = patientDB.filter(p => p.name.includes(v));
    else if (field === "bday") matches = patientDB.filter(p => p.birthday === fmtBdayInput(v));
    if (matches.length === 1) applyDBRow(matches[0]);
    else if (matches.length > 1) setDbPicker(matches);
  };
  const applyDBRow = (row) => {
    setPatient(row.name); setChartNum(row.chartNum);
    setBday(row.birthday); setIdNum(row.idNum); setDbPicker(null);
  };
  const ds = fd(date);
  const occupied = useMemo(() => luSlotOccupied(appts, ds, time, dur, null), [appts, ds, time, dur]);
  const allOpen = useMemo(() => {
    for (let i = 0; i < dur / 15; i++) {
      const t = fM(toM(time) + i * 15);
      if (isLuSlotClosed(ds, t, luSlotCfg)) return false;
    }
    return true;
  }, [ds, time, dur, luSlotCfg]);
  const hasBuf = useMemo(() => luBufferConflict(appts, ds, time, dur, null), [appts, ds, time, dur]);
  const canBook = !occupied && (isAdmin || (isLuDateOpen(ds) && allOpen && !hasBuf && !isFrontLuBlockedBySpecialDay(ds)));

  // Font sizes: admin = +3 levels (lbl 11→14, inp 13→16, body 12→15)
  const fs = isAdmin ? { lbl: 14, inp: 16, btn: 15, note: 13, err: 14 } : { lbl: 11, inp: 13, btn: 14, note: 12, err: 11 };
  const aLbl = { display: "block", marginBottom: 4, fontSize: fs.lbl, fontWeight: 600, color: "#5A4A3A" };
  const aInp = { ...inp, fontSize: fs.inp };

  const finalBook = async (data) => {
    try {
      await onBook(data);
      onClose();
    } catch (e) {
      // 錯誤已由 onBook 內部顯示 alertMsg，這裡不關閉視窗，讓使用者可修改重試
    }
  };
  const doBook = () => {
    if (!patient.trim()) { setErr("請輸入患者姓名"); return; }
    if (isAdmin && !chartNum.trim()) { setErr("請輸入病歷號"); return; }
    if (!isAdmin && !isValidBdayFront(bday.trim())) { setErr("請輸入生日（民國年月日，六碼或七碼；民國100年後出生為七碼，如 1000515）"); return; }
    if (!luValidRange(time, dur)) { setErr("超出盧獨立時段"); return; }
    finalBook({ id: Date.now(), date: ds, time, duration: dur, patient: patient.trim(), birthday: bday.trim(), idNum: idNum.trim(), chartNum: chartNum.trim(), selfRef, note: note.trim() });
  };
  const submit = () => {
    if (!patient.trim()) { setErr("請輸入患者姓名"); return; }
    if (isAdmin && !chartNum.trim()) { setErr("請輸入病歷號"); return; }
    if (!isAdmin && !isValidBdayFront(bday.trim())) { setErr("請輸入生日（民國年月日，六碼或七碼；民國100年後出生為七碼，如 1000515）"); return; }
    if (!isAdmin && hasBuf) { setErr("此時段緊鄰連續治療，需留緩衝時間，無法預約"); return; }
    if (isAdmin && hasBuf && !occupied) { setConfirmBuf({ patient: patient.trim(), birthday: bday.trim(), idNum: idNum.trim(), chartNum: chartNum.trim(), note: note.trim() }); return; }
    doBook();
  };

  return (<div style={{ display: "flex", flexDirection: "column", gap: isAdmin ? 16 : 12 }}>
    <div style={{ background: "#FFF8E6", border: "1.5px solid #E8DCC0", borderRadius: 8, padding: "10px 13px", fontSize: fs.note, color: "#5A4A3A", lineHeight: 1.7 }}>
      <span style={{ fontWeight: 700, color: "#B8860B" }}>📌 注意：</span>此表單僅限預約徒手。若須預約震波請回到大預約表，並選擇不指定治療師，並於報到時跟櫃台說有同時約徒手及震波。
    </div>
    <div style={{ background: "#E8F5F0", borderRadius: 7, padding: "8px 12px", display: "flex", gap: 14, fontSize: isAdmin ? 15 : 12, color: "#1A6B5A" }}><span>📅 {ds}</span><span>🕐 {time}</span><span style={{ marginLeft: "auto", fontWeight: 600 }}>盧獨立時段</span></div>
    <div><label style={aLbl}>患者姓名 *</label><input value={patient} onChange={e => setPatient(e.target.value)} onBlur={e => isAdmin && dbSearch("name", e.target.value)} style={aInp} placeholder="請輸入全名" /></div>
    {isAdmin && <div><label style={aLbl}>病歷號 *</label><input value={chartNum} onChange={e => setChartNum(e.target.value)} onBlur={e => dbSearch("chartNum", e.target.value)} style={aInp} placeholder="請輸入病歷號" /></div>}
    {isAdmin
      ? <div><label style={aLbl}>生日（民國年月日，六碼或七碼，選填）</label><input value={bday} onChange={e => setBday(fmtBdayInput(e.target.value))} onBlur={e => dbSearch("bday", e.target.value)} style={aInp} placeholder="如 800515 或 1000515" maxLength={7} /></div>
      : <div><label style={aLbl}>生日（民國年月日，六碼或七碼）*</label><input value={bday} onChange={e => setBday(fmtBdayInput(e.target.value))} style={aInp} placeholder="如 800515 或 1000515" maxLength={7} /></div>}
    {!isAdmin && <div><label style={aLbl}>病歷號（選填）</label><input value={chartNum} onChange={e => setChartNum(e.target.value)} style={aInp} placeholder="若有病歷號請填入" /></div>}
    {dbPicker && <div style={{ position: "fixed", inset: 0, zIndex: 3000, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }} onClick={() => setDbPicker(null)}>
      <div style={{ background: "white", borderRadius: 12, padding: 20, maxWidth: 380, width: "100%", fontFamily: "'Noto Sans TC', sans-serif", maxHeight: 400, overflow: "auto" }} onClick={e => e.stopPropagation()}>
        <div style={{ fontWeight: 700, fontSize: 14, color: "#3D2B1F", marginBottom: 12 }}>找到 {dbPicker.length} 筆符合患者，請選擇：</div>
        {dbPicker.slice(0, 20).map((row, i) => (<button key={i} onClick={() => applyDBRow(row)} style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 14px", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", marginBottom: 6, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif", fontSize: 13 }}>
          <strong>#{row.chartNum}</strong> {row.name} <span style={{ color: "#8B7355", marginLeft: 8, fontSize: 12 }}>生日 {row.birthday}</span>
        </button>))}
        <button onClick={() => setDbPicker(null)} style={{ marginTop: 4, padding: "8px 0", width: "100%", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#8B7355", cursor: "pointer", fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>取消</button>
      </div>
    </div>}
    <div><label style={aLbl}>治療時長</label><div style={{ display: "flex", gap: 5 }}>{DURATIONS.map(d => (<button key={d} onClick={() => { setDur(d); setErr(""); }} style={{ flex: 1, padding: "7px 0", borderRadius: 7, cursor: "pointer", fontSize: fs.btn, border: dur === d ? `2px solid ${LU_COLOR}` : "1.5px solid #D4C5A9", background: dur === d ? "#E8F5F0" : "#FFFDF5", color: dur === d ? LU_COLOR : "#5A4A3A", fontWeight: dur === d ? 700 : 500, fontFamily: "'Noto Sans TC', sans-serif" }}>{d} 分</button>))}</div></div>
    {isAdmin && <div><label style={aLbl}>自轉／非自轉</label><div style={{ display: "flex", gap: 5 }}>{[{ v: true, l: "自轉" }, { v: false, l: "非自轉" }].map(o => (<button key={String(o.v)} onClick={() => setSelfRef(o.v)} style={{ flex: 1, padding: "7px 0", borderRadius: 7, cursor: "pointer", fontSize: fs.btn, border: selfRef === o.v ? `2px solid ${LU_COLOR}` : "1.5px solid #D4C5A9", background: selfRef === o.v ? "#E8F5F0" : "#FFFDF5", color: selfRef === o.v ? LU_COLOR : "#5A4A3A", fontWeight: selfRef === o.v ? 700 : 500, fontFamily: "'Noto Sans TC', sans-serif" }}>{o.l}</button>))}</div></div>}
    {isAdmin && <div><label style={aLbl}>附註（選填）</label><input value={note} onChange={e => setNote(e.target.value)} style={{ ...aInp, width: "100%", boxSizing: "border-box" }} placeholder="可填寫特殊需求或備忘" /></div>}
    {occupied && <div style={{ padding: 8, background: "#FFF5F2", borderRadius: 7, fontSize: fs.err, color: "#C2563A", border: "1px solid #E8C8C0" }}>此時段已有預約</div>}
    {!occupied && !allOpen && !isAdmin && <div style={{ padding: 8, background: "#FFF5F2", borderRadius: 7, fontSize: fs.err, color: "#C2563A", border: "1px solid #E8C8C0" }}>此時段未開放</div>}
    {!occupied && hasBuf && !isAdmin && <div style={{ padding: 8, background: "#FFF8E6", borderRadius: 7, fontSize: fs.err, color: "#B8860B", border: "1px solid #E8DCC0" }}>此時段需間隔緩衝</div>}
    {err && <div style={{ color: "#C2563A", fontSize: fs.err, background: "#FFF0EB", padding: "5px 9px", borderRadius: 5 }}>{err}</div>}
    <button onClick={submit} disabled={!canBook} style={{ padding: isAdmin ? 14 : 11, borderRadius: 9, border: "none", cursor: canBook ? "pointer" : "not-allowed", background: canBook ? `linear-gradient(135deg, ${LU_COLOR}, #145A4A)` : "#CCBFB0", color: "white", fontSize: isAdmin ? 17 : 14, fontWeight: 700, fontFamily: "'Noto Sans TC', sans-serif" }}>確認預約</button>
    <ConfirmModal open={!!confirmBuf} message="此時段緊鄰連續治療45分鐘以上，確定仍要預約嗎？" onOk={() => { setConfirmBuf(null); finalBook({ id: Date.now(), date: ds, time, duration: dur, patient: confirmBuf.patient, birthday: confirmBuf.birthday, idNum: confirmBuf.idNum || "", chartNum: confirmBuf.chartNum || "", selfRef, note: confirmBuf.note || "" }); }} onCancel={() => setConfirmBuf(null)} />
  </div>);
}

/* ═══════════════════════════════════════════ Admin Detail (main) ═══════════════════════════════════════════ */
function AdminDetail({ appt, appts, onClose, onDelete, onUpdate, onAlert, onCopyDates, onStartCopy, onAddExtra }) {
  const [editing, setEditing] = useState(false); const [showCopy, setShowCopy] = useState(false); const [copySelected, setCopySelected] = useState([]);
  const [th, setTh] = useState(appt.therapist); const [onDuty, setOnDuty] = useState(appt.onDuty); const [selfRef, setSelfRef] = useState(appt.selfRef ?? false);
  const [editTreats, setEditTreats] = useState(() => getApptTreats(appt));
  const [editManualDur, setEditManualDur] = useState(() => getApptManualDur(appt) || 15);
  const [editSwDoses, setEditSwDoses] = useState(() => getApptSwDoses(appt) || 1);
  const [editLaserDoses, setEditLaserDoses] = useState(() => getApptLaserDoses(appt) || 1);
  const [note, setNote] = useState(appt.note || "");
  const [reconfirm, setReconfirm] = useState(appt.reconfirm ?? false);
  const [confirmSave, setConfirmSave] = useState(null);
  const [editPatient, setEditPatient] = useState(appt.patient || "");
  const [editChartNum, setEditChartNum] = useState(appt.chartNum || "");
  const [editIdNum, setEditIdNum] = useState(appt.idNum || "");
  const [editBday, setEditBday] = useState(appt.birthday || "");
  const t = TH_MAP[appt.therapist] || TH_MAP["X"];
  const sel = { padding: "6px 9px", borderRadius: 7, border: "1.5px solid #D4C5A9", fontSize: 12, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", cursor: "pointer", width: "100%" };
  const futureDates = useMemo(() => { const d = new Date(appt.date), dow = d.getDay(), y = d.getFullYear(), mo = d.getMonth(); const dim = new Date(y, mo + 1, 0).getDate(), dates = []; for (let day = d.getDate() + 1; day <= dim; day++) { const c = new Date(y, mo, day); if (c.getDay() === dow) dates.push(fd(c)); } return dates; }, [appt.date]);

  const editDur = useMemo(() => calcTreatDur(editTreats, editManualDur, editSwDoses, editLaserDoses), [editTreats, editManualDur, editSwDoses, editLaserDoses]);
  const toggleEditTreat = (id) => setEditTreats(prev => prev.includes(id) ? prev.filter(t2 => t2 !== id) : [...prev, id]);

  const doSave = () => { onUpdate(appt.id, { therapist: th, onDuty, duration: editDur, selfRef, note, reconfirm,
    patient: editPatient.trim(), chartNum: editChartNum.trim(), idNum: editIdNum.trim(), birthday: editBday.trim(),
    treats: editTreats, manualDur: editTreats.includes("manual") ? editManualDur : 0, swDoses: editTreats.includes("shockwave") ? editSwDoses : 0, laserDoses: editTreats.includes("laser") ? editLaserDoses : 0 }); setEditing(false); };

  const save = () => {
    if (editTreats.length === 0) { onAlert("請選擇至少一項治療項目"); return; }
    if (!validRange(appt.time, editDur)) { onAlert("修改後的時長超出營業時間"); return; }
    if (th === "X") { doSave(); return; }
    const warnings = [];
    if (onDuty && onDutySlotConflict(appts, appt.date, appt.time, editDur, appt.id)) warnings.push("此時段已有其他班內治療師");
    if (bufferConflict(appts, appt.date, appt.time, editDur, th, appt.id)) warnings.push("違反同治療師 15 分鐘緩衝規定");
    if (warnings.length > 0) { setConfirmSave(warnings.join("，且") + "，確定仍要儲存嗎？"); return; }
    doSave();
  };
  return (<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
    <div style={{ background: `${t.color}12`, border: `1.5px solid ${t.color}40`, borderRadius: 9, padding: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <div style={{ width: 28, height: 28, borderRadius: "50%", background: t.color, color: "white", fontWeight: 700, fontSize: 13, display: "flex", alignItems: "center", justifyContent: "center" }}>{thLabel(t)}</div>
        <div style={{ flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 15 }}>{appt.patient}</span>
            <input value={note} onChange={e => { setNote(e.target.value); }} onBlur={() => onUpdate(appt.id, { note })} placeholder="附註" style={{ padding: "3px 8px", borderRadius: 5, border: "1.5px solid #D4C5A9", fontSize: 12, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", width: 100 }} />
            <label style={{ display: "flex", alignItems: "center", gap: 3, cursor: "pointer", fontSize: 12, color: reconfirm ? "#2E7D6F" : "#8B7355", fontWeight: 600 }}>
              <input type="checkbox" checked={reconfirm} onChange={e => { setReconfirm(e.target.checked); onUpdate(appt.id, { reconfirm: e.target.checked }); }} style={{ accentColor: "#2E7D6F" }} />再確認
            </label>
          </div>
          <div style={{ fontSize: 12, color: "#8B7355" }}>{appt.chartNum ? `病歷號：${appt.chartNum}` : `生日：${appt.birthday}`}</div>
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 13 }}><div><span style={{ color: "#8B7355" }}>日期：</span>{appt.date}</div><div><span style={{ color: "#8B7355" }}>時間：</span>{appt.time}</div></div>
    </div>
    {!editing && !showCopy && <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 13, padding: "0 2px" }}>
      <div><span style={{ color: "#8B7355" }}>治療師：</span><strong>{TH_MAP[th]?.name || "不指定"}</strong></div>
      <div><span style={{ color: "#8B7355" }}>項目：</span><strong>{getApptTreatLabel(appt)}</strong></div>
      <div><span style={{ color: "#8B7355" }}>時長：</span><strong>{appt.duration} 分（{appt.duration / 15} 格）</strong></div>
      <div><span style={{ color: "#8B7355" }}>班別：</span><strong style={{ color: onDuty ? "#2E7D6F" : "#C2563A" }}>{onDuty ? "班內" : "班外"}</strong></div>
      <div><span style={{ color: "#8B7355" }}>轉介：</span><strong style={{ color: selfRef ? "#5B6ABF" : "#B8860B" }}>{selfRef ? "自轉" : "非自轉"}</strong></div>
    </div>}
    {editing && <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 2px" }}>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>姓名</label><input value={editPatient} onChange={e => setEditPatient(e.target.value)} style={{ ...sel, cursor: "text" }} /></div>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>病歷號</label><input value={editChartNum} onChange={e => setEditChartNum(e.target.value)} style={{ ...sel, cursor: "text" }} /></div>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>身分證字號</label><input value={editIdNum} onChange={e => setEditIdNum(e.target.value.toUpperCase())} style={{ ...sel, cursor: "text" }} maxLength={10} /></div>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>生日（民國年月日，六碼或七碼）</label><input value={editBday} onChange={e => setEditBday(fmtBdayInput(e.target.value))} style={{ ...sel, cursor: "text" }} maxLength={7} /></div>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>治療師</label><select value={th} onChange={e => setTh(e.target.value)} style={sel}>{[...THERAPISTS.map(t2 => <option key={t2.id} value={t2.id}>{t2.name}</option>), <option key="X" value="X">不指定</option>]}</select></div>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>班內／班外</label><select value={onDuty ? "on" : "off"} onChange={e => setOnDuty(e.target.value === "on")} style={sel}><option value="on">班內</option><option value="off">班外</option></select></div>
        <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>自轉／非自轉</label><select value={selfRef ? "self" : "other"} onChange={e => setSelfRef(e.target.value === "self")} style={sel}><option value="self">自轉</option><option value="other">非自轉</option></select></div>
      </div>
      <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>治療項目（可複選）</label>
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>{TREAT_TYPES.map(tt => { const s = editTreats.includes(tt.id); return (<button key={tt.id} onClick={() => toggleEditTreat(tt.id)} style={{ padding: "4px 10px", borderRadius: 6, cursor: "pointer", fontSize: 11, border: s ? "2px solid #C2563A" : "1.5px solid #D4C5A9", background: s ? "#FFF0EB" : "#FFFDF5", color: s ? "#C2563A" : "#5A4A3A", fontWeight: s ? 700 : 500, fontFamily: "'Noto Sans TC', sans-serif" }}>{tt.label}</button>); })}</div>
      </div>
      {editTreats.includes("manual") && <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>徒手時長</label><select value={String(editManualDur)} onChange={e => setEditManualDur(Number(e.target.value))} style={sel}>{DURATIONS.map(d => <option key={d} value={String(d)}>{d} 分鐘</option>)}</select></div>}
      {editTreats.includes("shockwave") && <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>震波份數</label><select value={String(editSwDoses)} onChange={e => setEditSwDoses(Number(e.target.value))} style={sel}><option value="1">1 份</option><option value="2">2 份</option></select></div>}
      {editTreats.includes("laser") && <div><label style={{ fontSize: 11, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>雷射份數</label><select value={String(editLaserDoses)} onChange={e => setEditLaserDoses(Number(e.target.value))} style={sel}><option value="1">1 份</option><option value="2">2 份</option></select></div>}
      <div style={{ padding: "4px 8px", background: "#F0F8F0", borderRadius: 5, fontSize: 11, color: "#2E7D6F" }}>總占用：{editDur / 15} 格（{editDur} 分鐘）</div>
    </div>}
    {showCopy && <div style={{ padding: "10px 12px", background: "#EEEEFF", borderRadius: 8, fontSize: 13, color: "#5B6ABF", fontWeight: 600 }}>請關閉此視窗後點選目標時段</div>}
    {!editing && !showCopy && <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
      <button onClick={() => onUpdate(appt.id, { checkedIn: !appt.checkedIn })} style={{ flex: 1, padding: 9, borderRadius: 7, border: appt.checkedIn ? "1.5px solid #2E7D6F" : "1.5px solid #D4C5A9", background: appt.checkedIn ? "#E6F5EE" : "#FFFDF5", color: appt.checkedIn ? "#2E7D6F" : "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>{appt.checkedIn ? "✅ 報到成功" : "📋 報到"}</button>
      <button onClick={() => setEditing(true)} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>✏️ 編輯</button>
      <button onClick={() => { onStartCopy(appt); onClose(); }} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #5B6ABF", background: "#EEEEFF", color: "#5B6ABF", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>📋 複製</button>
      <button onClick={() => { onAddExtra(appt); onClose(); }} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #B8860B", background: "#FFF8E6", color: "#B8860B", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>外加</button>
      <button onClick={() => { onDelete(appt.id); onClose(); }} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #E8C8C0", background: "#FFF5F2", color: "#C2563A", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>🗑 刪除</button>
    </div>}
    {editing && <div style={{ display: "flex", gap: 6 }}><button onClick={save} style={{ flex: 1, padding: 9, borderRadius: 7, border: "none", background: "linear-gradient(135deg, #2E7D6F, #1F5C50)", color: "white", cursor: "pointer", fontWeight: 600, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>✓ 儲存</button><button onClick={() => setEditing(false)} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>取消</button></div>}
    <ConfirmModal open={!!confirmSave} message={confirmSave || ""} onOk={() => { setConfirmSave(null); doSave(); }} onCancel={() => setConfirmSave(null)} />
  </div>);
}

/* ═══════════════════════════════════════════ Front Week Grids ═══════════════════════════════════════════ */
function useIsMobile() {
  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 600);
  useEffect(() => {
    const handler = () => setIsMobile(window.innerWidth < 600);
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  }, []);
  return isMobile;
}

function FrontWeekGrid({ appts, selDate, onCellClick, mainSlotCfg, filterTh, cs }) {
  const isMobile = useIsMobile();
  const wd = useMemo(() => weekDates(selDate), [selDate]);
  const today = useMemo(() => fd(new Date()), []);
  const dsArr = useMemo(() => wd.map(d => fd(d)), [wd]);
  // Mobile: show single-day card view
  const [mobileDay, setMobileDay] = useState(() => {
    const now = new Date(); const dow = now.getDay();
    const offset = dow === 0 ? 0 : dow === 6 ? 5 : dow - 1;
    return Math.min(offset, 5);
  });

  const dayData = useMemo(() => wd.map((date, di) => { const ds = dsArr[di]; const isPast = ds <= today;
    // Next-month lock: blocked until the 25th of the current month
    if (!isPast && isNextMonthLocked(ds)) return SLOTS.map(time => ({ time, blocked: true, dimmed: false, isBuffer: false, noShift: false }));
    // Check if ANY therapist has ANY shift set (on or off) for this day
    const anyShift = !isPast && THERAPISTS.some(t => getShiftArr(t.id, date, cs).length > 0);
    // No-shift day (future): mark all slots as blocked + noShift
    if (!isPast && !anyShift) return SLOTS.map(time => ({ time, blocked: true, dimmed: false, isBuffer: false, noShift: true }));
    return SLOTS.map(time => {
    if (isPast) return { time, blocked: true, dimmed: false, isBuffer: false, noShift: false };
    // Saturday afternoon is not open to public
    if (date.getDay() === 6 && toM(time) >= M_AFT_START) return { time, blocked: true, dimmed: false, isBuffer: false, noShift: false };
    // Fixed closed slots by day-of-week
    const fixedClosed = FIXED_CLOSED_TIMES[date.getDay()]?.has(time) ?? false;
    const occ = appts.some(a => a.date === ds && a.onDuty && toM(time) >= toM(a.time) && toM(time) < toM(a.time) + a.duration);
    const closed = fixedClosed || mainSlotCfg[`${ds}-${time}`] === false;
    const blocked = occ || closed;
    let dimmed = false; let isBuffer = false;
    if (filterTh && !blocked) {
      const st = getPeriodStateAt(filterTh, date, time, cs);
      if (st !== "on") dimmed = true;
      else if (bufferConflict(appts, ds, time, 15, filterTh, null)) { dimmed = true; isBuffer = true; }
      else if (onDutySlotConflict(appts, ds, time, 15, null)) dimmed = true;
    } else if (!filterTh && !blocked) {
      // 不指定治療師：這格雖然沒被直接佔用、也沒被關閉，但實際上沒有任何一位治療師能提供服務（排班/緩衝/佔用）
      if (!computeAnyAvailable(appts, ds, date, time, 15, cs, false)) { dimmed = true; isBuffer = true; }
    }
    return { time, blocked, dimmed, isBuffer, noShift: false };
  }); }), [wd, dsArr, appts, mainSlotCfg, filterTh, cs, today]);

  // Mobile card view: show one day at a time
  if (isMobile) {
    const date = wd[mobileDay]; const ds = dsArr[mobileDay]; const slots = dayData[mobileDay];
    const isPast = ds <= today;
    const isNoShiftDay = !isPast && slots.every(s => s.noShift);
    const freePeriods = { m: [], a: [], e: [] };
    const bufPeriods = { m: [], a: [], e: [] };
    if (!isNoShiftDay) slots.forEach(s => {
      const m = toM(s.time);
      const pk = m < M_MORN_END ? "m" : m < M_EVE_START ? "a" : "e";
      if (!s.blocked && !s.dimmed) freePeriods[pk].push(s.time);
      else if (!s.blocked && s.isBuffer) bufPeriods[pk].push(s.time);
    });
    const periodLabels = [{ k: "m", l: "🌅 上午", color: "#C2563A" }, { k: "a", l: "☀️ 下午", color: "#2E7D6F" }, { k: "e", l: "🌙 晚上", color: "#5B6ABF" }];
    const totalFree = Object.values(freePeriods).reduce((s, arr) => s + arr.length, 0);
    const totalBuf = Object.values(bufPeriods).reduce((s, arr) => s + arr.length, 0);
    return (<div>
      {/* Day tabs */}
      <div style={{ display: "flex", gap: 3, marginBottom: 10, overflowX: "auto", paddingBottom: 4 }}>
        {wd.map((d, di) => { const isT = dsArr[di] === today; const isSel = di === mobileDay; const isPastDay = dsArr[di] <= today;
          return (<button key={di} onClick={() => setMobileDay(di)} style={{ flexShrink: 0, padding: "6px 10px", borderRadius: 7, border: isSel ? "2px solid #C2563A" : "1.5px solid #D4C5A9", background: isSel ? "#FFF0EB" : isPastDay ? "#F0EBE2" : "#FFFDF5", color: isSel ? "#C2563A" : isPastDay ? "#B5A898" : "#3D2B1F", fontWeight: isSel ? 700 : 500, fontSize: 12, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>
            <div>{`${d.getMonth()+1}/${d.getDate()}`}</div>
            <div style={{ fontSize: 10, color: isSel ? "#C2563A" : isT ? "#F0A080" : "#8B7355" }}>{WDAY[di]}{isT ? " 今" : ""}</div>
          </button>);
        })}
      </div>
      {/* Slot cards */}
      {isPast
        ? <div style={{ textAlign: "center", padding: "28px 0", color: "#B5A898", fontSize: 14 }}>此日期不開放線上預約</div>
        : isNoShiftDay
          ? <div style={{ textAlign: "center", padding: "28px 0", color: "#B5A898", fontSize: 14 }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>📅</div>
              本日未排班
            </div>
        : (totalFree === 0 && totalBuf === 0)
          ? <div style={{ textAlign: "center", padding: "28px 0", color: "#B5A898", fontSize: 14 }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>📭</div>
              {filterTh ? "此日所選治療師無可預約時段" : "此日無可預約時段"}
            </div>
          : <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {periodLabels.map(({ k, l, color }) => {
                const times = freePeriods[k];
                const bufs = filterTh ? bufPeriods[k] : [];
                if (times.length === 0 && bufs.length === 0) return null;
                return (<div key={k} style={{ background: "#FFFDF5", borderRadius: 9, border: "1px solid #E0D5C1", overflow: "hidden" }}>
                  <div style={{ padding: "8px 12px", background: `${color}12`, borderBottom: "1px solid #E0D5C1", fontWeight: 700, fontSize: 13, color }}>{l}</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: 10 }}>
                    {times.map(t => (<button key={t} onClick={() => onCellClick(date, t)} style={{ padding: "8px 14px", borderRadius: 7, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#3D2B1F", cursor: "pointer", fontSize: 14, fontWeight: 500, fontFamily: "'Noto Sans TC', sans-serif" }}
                      onMouseEnter={e => e.currentTarget.style.background = "#F0E0C8"} onMouseLeave={e => e.currentTarget.style.background = "#FFFDF5"}>{t}</button>))}
                    {bufs.map(t => (<button key={`buf-${t}`} disabled style={{ padding: "8px 14px", borderRadius: 7, border: "none", background: "#4A4A4A", color: "rgba(255,255,255,0.7)", cursor: "not-allowed", fontSize: 12, fontWeight: 500, fontFamily: "'Noto Sans TC', sans-serif", display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                      <span style={{ fontSize: 11, opacity: 0.6, textDecoration: "line-through" }}>{t}</span>
                      <span style={{ fontSize: 10, color: "#FFD97A", fontWeight: 700 }}>須緩衝</span>
                    </button>))}
                  </div>
                </div>);
              })}
            </div>
      }
    </div>);
  }

  const renderMap = useMemo(() => { const map = {}; for (let di = 0; di < 6; di++) { const col = dayData[di]; let i = 0; while (i < col.length) { if (col[i].blocked) { let j = i; while (j < col.length && col[j].blocked) j++; const isNoShift = col.slice(i, j).every(s => s.noShift); map[`${i}-${di}`] = { render: true, span: j - i, type: "blocked", noShift: isNoShift }; for (let k = i + 1; k < j; k++) map[`${k}-${di}`] = { render: false }; i = j; } else { map[`${i}-${di}`] = { render: true, span: 1, type: "free", time: col[i].time, dimmed: col[i].dimmed }; i++; } } } return map; }, [dayData]);
  return (<div style={{ overflowX: "auto", borderRadius: 9, border: "1px solid #E0D5C1" }}><table style={{ borderCollapse: "collapse", width: "100%", minWidth: 520, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>
    <thead><tr><th style={{ padding: "8px 4px", background: "#3D2B1F", color: "#F5EDDC", position: "sticky", left: 0, zIndex: 10, minWidth: 48, width: 48, borderRight: "2px solid #5A4A3A", fontSize: 13 }}>時間</th>
      {wd.map((date, di) => { const isT = dsArr[di] === today; return (<th key={di} style={{ padding: "6px 3px", background: isT ? "#5A3A2A" : "#3D2B1F", color: "#F5EDDC", borderLeft: "1px solid #5A4A3A", fontSize: 12, minWidth: 58, width: "16%" }}><div>{`${date.getMonth() + 1}/${date.getDate()}`}</div><div style={{ fontSize: 12, color: isT ? "#F0A080" : "#C4B49A", marginTop: 1 }}>{WDAY[di]}{isT && " 今"}</div></th>); })}</tr></thead>
    <tbody>{SLOTS.map((time, si) => { const isH = time.endsWith(":00"); const isBr = time === "14:00"; return (<tr key={time} style={{ ...(isBr ? { borderTop: "3px solid #C2563A" } : {}) }}><td style={{ padding: "2px 3px", textAlign: "center", background: isH ? "#F0E8D8" : "#F8F2E6", position: "sticky", left: 0, zIndex: 5, borderRight: "2px solid #D4C5A9", borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5", fontWeight: isH ? 700 : 400, color: isH ? "#3D2B1F" : "#8B7355", fontSize: isH ? 13 : 12, height: 26 }}>{time}</td>
      {wd.map((date, di) => { const cell = renderMap[`${si}-${di}`]; if (!cell || !cell.render) return null; if (cell.type === "blocked") return (<td key={di} rowSpan={cell.span} style={{ background: "#2A2A2A", color: "rgba(255,255,255,0.75)", textAlign: "center", verticalAlign: "middle", fontSize: 12, borderLeft: "1px solid #2A2A2A", borderTop: "none", padding: "4px 2px" }}>{cell.noShift ? <span>未排班<br />或已占用</span> : cell.span >= 2 ? <span>未開放<br />或已占用</span> : <span>已占用</span>}</td>);
        const dim = cell.dimmed;
        return (<td key={di} style={{ borderLeft: "1px solid #EDE5D5", borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5", padding: 0, height: 28, cursor: dim ? "default" : "pointer", background: dim ? "#8E8E8E" : "#FFFDF5", opacity: 1 }} onClick={() => !dim && onCellClick(date, cell.time)} onMouseEnter={e => { if (!dim) e.currentTarget.style.background = "#F0E0C8"; }} onMouseLeave={e => { if (!dim) e.currentTarget.style.background = "#FFFDF5"; }} />); })}</tr>); })}</tbody>
  </table></div>);
}

function LuFrontWeekGrid({ appts, selDate, onCellClick, luSlotCfg }) {
  const wd = useMemo(() => luWeekDates(selDate), [selDate]);
  const dsArr = useMemo(() => wd.map(d => fd(d)), [wd]);
  const LU_WDAY = ["週一", "週二", "週四"];
  const dayData = useMemo(() => wd.map((date, di) => { const ds = dsArr[di]; const open = isLuDateOpen(ds) && !isNextMonthLocked(ds) && !isFrontLuBlockedBySpecialDay(ds); return LU_SLOTS.map(time => {
    if (!open) return { time, blocked: true };
    const m = toM(time); const occ = appts.some(a => a.date === ds && m >= toM(a.time) && m < toM(a.time) + a.duration);
    const closed = isLuSlotClosed(ds, time, luSlotCfg);
    return { time, blocked: occ || closed };
  }); }), [wd, dsArr, appts, luSlotCfg]);
  const renderMap = useMemo(() => { const map = {}; for (let di = 0; di < 3; di++) { const col = dayData[di]; let i = 0; while (i < col.length) { if (col[i].blocked) { let j = i; while (j < col.length && col[j].blocked) j++; map[`${i}-${di}`] = { render: true, span: j - i, type: "blocked" }; for (let k = i + 1; k < j; k++) map[`${k}-${di}`] = { render: false }; i = j; } else { map[`${i}-${di}`] = { render: true, span: 1, type: "free", time: col[i].time }; i++; } } } return map; }, [dayData]);
  const todayStr = useMemo(() => fd(new Date()), []);
  return (<div style={{ overflowX: "auto", borderRadius: 9, border: `1px solid ${LU_COLOR}40` }}><table style={{ borderCollapse: "collapse", width: "100%", minWidth: 320, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>
    <thead><tr><th style={{ padding: "8px 4px", background: LU_COLOR, color: "white", position: "sticky", left: 0, zIndex: 10, minWidth: 48, width: 48, borderRight: `2px solid ${LU_COLOR}`, fontSize: 13 }}>時間</th>
      {wd.map((date, di) => { const ds = dsArr[di]; const isT = ds === todayStr; return (<th key={di} style={{ padding: "6px 3px", background: isT ? "#1D8068" : LU_COLOR, color: "white", borderLeft: `1px solid ${LU_COLOR}88`, fontSize: 12, minWidth: 80, width: "33%" }}><div>{`${date.getMonth() + 1}/${date.getDate()}`}</div><div style={{ fontSize: 12, color: isT ? "#A0E8D0" : "#88CCB8", marginTop: 1 }}>{LU_WDAY[di]}{isT && " 今"}</div></th>); })}</tr></thead>
    <tbody>{LU_SLOTS.map((time, si) => { const isH = time.endsWith(":00"); return (<tr key={time}><td style={{ padding: "2px 3px", textAlign: "center", background: isH ? "#E8F5F0" : "#F2FAF7", position: "sticky", left: 0, zIndex: 5, borderRight: `2px solid ${LU_COLOR}40`, borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8", fontWeight: isH ? 700 : 400, color: isH ? LU_COLOR : "#6BA898", fontSize: isH ? 13 : 12, height: 28 }}>{time}</td>
      {wd.map((date, di) => { const cell = renderMap[`${si}-${di}`]; if (!cell || !cell.render) return null; if (cell.type === "blocked") return (<td key={di} rowSpan={cell.span} style={{ background: "#2A2A2A", color: "rgba(255,255,255,0.75)", textAlign: "center", verticalAlign: "middle", fontSize: 12, borderLeft: "1px solid #2A2A2A", borderTop: "none", padding: "4px 2px" }}>{cell.span >= 2 ? <span>未開放<br />或已占用</span> : <span>已占用</span>}</td>); return (<td key={di} style={{ borderLeft: "1px solid #E0EDE8", borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8", padding: 0, height: 28, cursor: "pointer", background: "#F8FDFB" }} onClick={() => onCellClick(date, cell.time)} onMouseEnter={e => e.currentTarget.style.background = "#DDF0E8"} onMouseLeave={e => e.currentTarget.style.background = "#F8FDFB"} />); })}</tr>); })}</tbody>
  </table></div>);
}

/* ═══════════════════════════════════════════ Front Phone Lookup ═══════════════════════════════════════════ */
function PhoneLookup({ onAlert }) {
  const [mode, setMode] = useState("chart"); // "chart" | "namebday"
  const [chartQuery, setChartQuery] = useState("");
  const [nameQuery, setNameQuery] = useState("");
  const [bdayQuery, setBdayQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);

  const readyToSearch = mode === "chart" ? chartQuery.trim().length > 0 : (nameQuery.trim() && isValidBdayFront(bdayQuery));

  useEffect(() => {
    if (!readyToSearch) { setResults([]); setSearched(false); return; }
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const r = await callFn("lookupBookings", { mode, chartNum: chartQuery.trim(), name: nameQuery.trim(), birthday: bdayQuery });
        const merged = [
          ...(r.appts || []).map(a => ({ ...a, sys: "main" })),
          ...(r.luAppts || []).map(a => ({ ...a, sys: "lu" })),
        ].sort(sortByDateTime);
        setResults(merged);
      } catch (e) {
        console.error(e);
        onAlert?.("查詢失敗，請確認網路連線");
      } finally {
        setSearching(false); setSearched(true);
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [mode, chartQuery, nameQuery, bdayQuery, readyToSearch]);

  const handleDelete = async () => {
    if (!deleteTarget) return;
    if (deleteTarget.date === fd(new Date())) return; // 今日不可取消
    try {
      const r = await callFn("cancelBooking", { collection: deleteTarget.sys === "lu" ? "luAppts" : "appts", id: deleteTarget.id, chartNum: chartQuery.trim(), name: nameQuery.trim(), birthday: bdayQuery });
      if (r.success) {
        setResults(prev => prev.filter(a => a.id !== deleteTarget.id));
        onAlert?.("✅ 已成功取消預約");
      } else {
        onAlert?.("❌ 取消失敗：" + (r.error || "未知錯誤"));
      }
    } catch (e) {
      onAlert?.("❌ 取消失敗：" + e.message);
    }
    setDeleteTarget(null);
  };
  return (<div style={{ maxWidth: 500, margin: "0 auto" }}>
    <div style={{ textAlign: "center", marginBottom: 20 }}><div style={{ fontSize: 42, marginBottom: 8 }}>🔍</div><h2 style={{ margin: 0, fontFamily: "'Noto Serif TC', serif", color: "#3D2B1F", fontSize: 21 }}>預約查詢及取消</h2><p style={{ color: "#8B7355", fontSize: 15, margin: "6px 0 0 0" }}>輸入病歷號，或姓名＋生日查詢今日起的預約</p></div>
    <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
      {[{ k: "chart", l: "📋 病歷號" }, { k: "namebday", l: "👤 姓名＋生日" }].map(m => (
        <button key={m.k} onClick={() => { setMode(m.k); setChartQuery(""); setNameQuery(""); setBdayQuery(""); }} style={{ flex: 1, padding: "8px 0", borderRadius: 8, border: mode === m.k ? "2px solid #C2563A" : "1.5px solid #D4C5A9", background: mode === m.k ? "#FFF0EB" : "#FFFDF5", color: mode === m.k ? "#C2563A" : "#5A4A3A", fontWeight: mode === m.k ? 700 : 500, fontSize: 14, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>{m.l}</button>
      ))}
    </div>
    {mode === "chart" && <input value={chartQuery} onChange={e => setChartQuery(e.target.value)} placeholder="輸入病歷號" style={{ width: "100%", padding: "14px 18px", borderRadius: 10, border: "1.5px solid #D4C5A9", fontSize: 19, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", boxSizing: "border-box", outline: "none", textAlign: "center" }} />}
    {mode === "namebday" && <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <input value={nameQuery} onChange={e => setNameQuery(e.target.value)} placeholder="輸入姓名" style={{ width: "100%", padding: "12px 18px", borderRadius: 10, border: "1.5px solid #D4C5A9", fontSize: 17, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", boxSizing: "border-box", outline: "none", textAlign: "center" }} />
      <input value={bdayQuery} onChange={e => setBdayQuery(fmtBdayInput(e.target.value))} placeholder="生日（民國六或七碼，如 800515）" style={{ width: "100%", padding: "12px 18px", borderRadius: 10, border: "1.5px solid #D4C5A9", fontSize: 17, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", boxSizing: "border-box", outline: "none", textAlign: "center", letterSpacing: 3 }} maxLength={7} />
    </div>}
    {mode === "namebday" && (!nameQuery.trim() || !isValidBdayFront(bdayQuery)) && (nameQuery || bdayQuery) && <p style={{ textAlign: "center", fontSize: 14, color: "#B5A898", margin: "8px 0 0 0" }}>請同時輸入姓名和生日（六碼或七碼）</p>}
    {searched && !searching && results.length === 0 && <div style={{ textAlign: "center", padding: "30px 0", color: "#8B7355" }}><div style={{ fontSize: 38, marginBottom: 8 }}>📭</div><p style={{ margin: 0, fontSize: 16 }}>查無今日以後的預約紀錄</p></div>}
    {results.length > 0 && <div style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 8 }}><p style={{ fontSize: 15, color: "#8B7355", margin: 0 }}>找到 {results.length} 筆</p>
      {results.map(a => { const isLu = a.sys === "lu"; const thObj = isLu ? null : (TH_MAP[a.therapist] || TH_MAP["X"]); const color = isLu ? LU_COLOR : thObj.color; const isToday = a.date === fd(new Date()); return (<div key={a.id} style={{ background: "#FFFDF5", border: `1.5px solid ${color}40`, borderRadius: 10, padding: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}><div style={{ width: 28, height: 28, borderRadius: "50%", background: color, color: "white", fontWeight: 700, fontSize: 13, display: "flex", alignItems: "center", justifyContent: "center" }}>{isLu ? "盧" : thLabel(TH_MAP[a.therapist] || TH_MAP["X"])}</div><span style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 17 }}>{isLu ? "盧獨立時段" : thObj.name}</span>{isToday && <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 700, color: "#2E7D6F", background: "#E6F5EE", padding: "2px 8px", borderRadius: 4 }}>今日</span>}</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 15 }}><div><span style={{ color: "#8B7355" }}>日期：</span><strong>{a.date}</strong></div><div><span style={{ color: "#8B7355" }}>時間：</span><strong>{a.time}</strong></div><div><span style={{ color: "#8B7355" }}>時長：</span>{a.duration} 分鐘</div><div><span style={{ color: "#8B7355" }}>患者：</span>{maskN(a.patient)}</div></div>
        {isToday
          ? <div style={{ marginTop: 10, padding: "8px 12px", borderRadius: 7, background: "#F5F0E5", border: "1px solid #E0D5C1", fontSize: 12, color: "#8B7355", textAlign: "center" }}>今日預約不可線上取消，如需取消請來電洽詢</div>
          : <button onClick={() => setDeleteTarget(a)} style={{ marginTop: 10, width: "100%", padding: "8px 0", borderRadius: 7, border: "1.5px solid #E8C8C0", background: "#FFF5F2", color: "#C2563A", cursor: "pointer", fontWeight: 600, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>🗑 取消此預約</button>}
      </div>); })}</div>}
    {deleteTarget && (<div style={{ position: "fixed", inset: 0, zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div onClick={() => setDeleteTarget(null)} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.3)" }} />
      <div style={{ position: "relative", background: "#FFFDF5", borderRadius: 12, padding: "28px 32px", maxWidth: 380, width: "88%", boxShadow: "0 16px 60px rgba(0,0,0,0.2)", textAlign: "center" }}>
        <div style={{ fontSize: 36, marginBottom: 12 }}>⚠️</div>
        <p style={{ fontSize: 14, fontWeight: 600, color: "#3D2B1F", margin: "0 0 6px 0", lineHeight: 1.5 }}>確定要取消以下預約嗎？</p>
        <p style={{ fontSize: 13, color: "#C2563A", margin: "0 0 18px 0" }}>{deleteTarget.date} {deleteTarget.time}｜{maskN(deleteTarget.patient)}</p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
          <button onClick={handleDelete} style={{ padding: "9px 24px", borderRadius: 8, border: "none", background: "#C2563A", color: "white", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>確認取消</button>
          <button onClick={() => setDeleteTarget(null)} style={{ padding: "9px 24px", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>返回</button>
        </div>
      </div>
    </div>)}
  </div>);
}

/* ═══════════════════════════════════════════ Admin Grids (main) ═══════════════════════════════════════════ */
function AdminWeekGrid({ appts, selDate, onCellClick, onApptClick, filterTh, cs, mainSlotCfg }) {
  const wd = useMemo(() => weekDates(selDate), [selDate]);
  const dsArr = useMemo(() => wd.map(d => fd(d)), [wd]);
  const todayStr = useMemo(() => fd(new Date()), []);
  const getStart = useCallback((ds, t) => appts.find(a => a.date === ds && a.time === t), [appts]); const getAt = useCallback((ds, t) => { const m = toM(t); return appts.find(a => a.date === ds && m >= toM(a.time) && m < toM(a.time) + a.duration); }, [appts]);
  return (<div style={{ overflowX: "auto", borderRadius: 9, border: "1px solid #E0D5C1" }}><table style={{ borderCollapse: "collapse", width: "100%", minWidth: 520, fontSize: 15, fontFamily: "'Noto Sans TC', sans-serif" }}>
    <thead><tr><th style={{ padding: "7px 4px", background: "#3D2B1F", color: "#F5EDDC", position: "sticky", left: 0, zIndex: 10, minWidth: 48, width: 48, borderRight: "2px solid #5A4A3A", fontSize: 15 }}>時間</th>{wd.map((date, di) => { const isT = dsArr[di] === todayStr; return (<th key={di} style={{ padding: "5px 3px", background: isT ? "#5A3A2A" : "#3D2B1F", color: "#F5EDDC", borderLeft: "1px solid #5A4A3A", fontSize: 14, minWidth: 58, width: "15%" }}><div>{`${date.getMonth() + 1}/${date.getDate()}`}</div><div style={{ fontSize: 14, color: isT ? "#F0A080" : "#C4B49A", marginTop: 1 }}>{WDAY[di]}{isT && " 今"}</div></th>); })}</tr></thead>
    <tbody>{SLOTS.map((time) => { const isH = time.endsWith(":00"); const isBr = time === "14:00"; return (<tr key={time} style={{ ...(isBr ? { borderTop: "3px solid #C2563A" } : {}) }}><td style={{ padding: "1px 3px", textAlign: "center", background: isH ? "#F0E8D8" : "#F8F2E6", position: "sticky", left: 0, zIndex: 5, borderRight: "2px solid #D4C5A9", borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5", fontWeight: isH ? 700 : 400, color: isH ? "#3D2B1F" : "#8B7355", fontSize: isH ? 12 : 11, height: 26 }}>{time}</td>
      {wd.map((date, di) => { const ds = dsArr[di]; const as = getStart(ds, time); const aa = getAt(ds, time); const occ = !!aa; const th = aa ? (TH_MAP[aa.therapist] || TH_MAP["X"]) : null;
        const fState = filterTh && !occ ? getPeriodStateAt(filterTh, date, time, cs) : null;
        const dim = filterTh && !occ && fState !== "on" && fState !== "off";
        const satAftBlock = isSatAft(date, time);
        const adminClosed = !occ && !satAftBlock && mainSlotCfg && (satAftBlock ? mainSlotCfg[`${ds}-${time}`] !== true : mainSlotCfg[`${ds}-${time}`] === false);
        const fixedBlock = isAdminFixedClosed(date, time);
        const isBlocked = fixedBlock ? mainSlotCfg[`${ds}-${time}`] !== true : adminClosed;
        const notMyAppt = filterTh && occ;
        const showBlack = isBlocked || dim || notMyAppt;
        return (<td key={di} onClick={() => occ && !filterTh ? onApptClick(aa) : !dim && !isBlocked && !notMyAppt && onCellClick(date, time)} style={{ borderLeft: "1px solid #EDE5D5", borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5", padding: 0, height: 26, cursor: showBlack ? "default" : "pointer", position: "relative", background: showBlack ? "#2A2A2A" : occ ? `${th.color}18` : "#FFFDF5", opacity: 1 }} onMouseEnter={e => { if (!showBlack) e.currentTarget.style.background = "#F0E0C8"; }} onMouseLeave={e => { if (!showBlack) e.currentTarget.style.background = "#FFFDF5"; }}>{as && !filterTh && (()=>{ const asth = TH_MAP[as.therapist] || TH_MAP["X"]; return (<div style={{ position: "absolute", top: 1, left: 1, right: 1, height: (as.duration / 15) * 26 - 2, background: `linear-gradient(135deg, ${asth.color}EE, ${asth.color}AA)`, borderRadius: 3, zIndex: 2, padding: "2px 4px", color: "white", fontSize: 10, fontWeight: 600, overflow: "hidden", display: "flex", flexDirection: "column", border: as.checkedIn ? "2px solid #FFD700" : as.onDuty ? "none" : "1.5px dashed rgba(255,255,255,0.6)" }}><div style={{ display: "flex", justifyContent: "space-between" }}><span>{as.patient.slice(0, 3)}</span><span style={{ opacity: 0.8, fontSize: 9 }}>{thLabel(asth)}</span></div>{as.duration >= 30 && <span style={{ fontSize: 9, opacity: 0.75 }}>{as.duration}m·{as.onDuty ? "內" : "外"}</span>}</div>);})()}</td>); })}</tr>); })}</tbody>
  </table></div>);
}

function AdminDayView({ appts, luAppts, selDate, onApptClick, onCellClick, mainSlotCfg, setMainSlotCfg, luSlotCfg, filterTh, cs }) {
  const [auditTh, setAuditTh] = useState(null); // 對帳模式: null(off) | "all" | therapistId
  const ds = fd(selDate); const dayA = useMemo(() => appts.filter(a => a.date === ds), [appts, ds]);
  const getStarts = useCallback(time => dayA.filter(a => a.time === time), [dayA]);
  const getAllAt = useCallback(time => { const m = toM(time); return dayA.filter(a => m >= toM(a.time) && m < toM(a.time) + a.duration); }, [dayA]);
  const stats = useMemo(() => ({ t: dayA.length, m: dayA.reduce((s, a) => s + a.duration, 0), on: dayA.filter(a => a.onDuty).length, off: dayA.filter(a => !a.onDuty).length, sr: dayA.filter(a => a.selfRef).length }), [dayA]);
  const toggleSlot = (time) => {
    const k = `${ds}-${time}`;
    if (isAdminFixedClosed(selDate, time)) {
      // Default-closed: toggle open(true) ↔ default(undefined)
      setMainSlotCfg(prev => ({ ...prev, [k]: prev[k] === true ? undefined : true }));
    } else {
      setMainSlotCfg(prev => ({ ...prev, [k]: prev[k] === false ? undefined : false }));
    }
  };
  const [showPrint, setShowPrint] = useState(false);
  const printContent = useMemo(() => {
    const dateLabel = `${selDate.getFullYear()}/${selDate.getMonth() + 1}/${selDate.getDate()} ${WDAY[(selDate.getDay() + 6) % 7]}`;
    const rows = [];
    SLOTS.forEach(time => {
      const satAft = isSatAft(selDate, time);
      const k = `${ds}-${time}`;
      const closed = satAft ? mainSlotCfg[k] !== true : mainSlotCfg[k] === false;
      const starts = dayA.filter(a => a.time === time);
      const conts = dayA.filter(a => a.time !== time && toM(a.time) < toM(time) && toM(time) < toM(a.time) + a.duration);
      if (starts.length > 0) {
        starts.forEach(a => {
          const th = TH_MAP[a.therapist] || TH_MAP["X"];
          rows.push({ time, thLabel: thLabel(th), color: th.color, patient: a.patient, chartNum: a.chartNum, birthday: a.birthday, duration: a.duration, ttLabel: getApptTreatLabel(a), note: a.note, onDuty: a.onDuty, type: "appt", isCont: false });
        });
      } else if (conts.length > 0) {
        conts.forEach(a => {
          const th = TH_MAP[a.therapist] || TH_MAP["X"];
          rows.push({ time, thLabel: thLabel(th), color: th.color, patient: a.patient, chartNum: a.chartNum, birthday: a.birthday, duration: a.duration, ttLabel: getApptTreatLabel(a), note: a.note, onDuty: a.onDuty, type: "appt", isCont: true });
        });
      } else {
        rows.push({ time, type: closed ? "closed" : "empty" });
      }
    });
    // Lu rows: only afternoon slots (14:00+) with same structure
    const luDayA = luAppts ? luAppts.filter(a => a.date === ds) : [];
    const luRows = [];
    LU_SLOTS.forEach(time => {
      const luClosed = isLuSlotClosed(ds, time, luSlotCfg || {});
      const starts = luDayA.filter(a => a.time === time);
      const conts = luDayA.filter(a => a.time !== time && toM(a.time) < toM(time) && toM(time) < toM(a.time) + a.duration);
      if (starts.length > 0) {
        starts.forEach(a => {
          luRows.push({ time, patient: a.patient, chartNum: a.chartNum, birthday: a.birthday, duration: a.duration, note: a.note, type: "appt", isCont: false });
        });
      } else if (conts.length > 0) {
        conts.forEach(a => {
          luRows.push({ time, patient: a.patient, chartNum: a.chartNum, birthday: a.birthday, duration: a.duration, note: a.note, type: "appt", isCont: true });
        });
      } else {
        luRows.push({ time, type: luClosed ? "closed" : "empty" });
      }
    });
    return { dateLabel, rows, luRows };
  }, [selDate, dayA, mainSlotCfg, ds, luAppts, luSlotCfg]);
  return (<div>
    {/* 對帳專用 toolbar */}
    <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
      <button onClick={() => setAuditTh(auditTh ? null : "all")} style={{ padding: "5px 12px", borderRadius: 7, border: auditTh ? "2px solid #C2563A" : "1.5px solid #D4C5A9", background: auditTh ? "#FFF0EB" : "#FFFDF5", color: auditTh ? "#C2563A" : "#5A4A3A", fontWeight: auditTh ? 700 : 500, cursor: "pointer", fontSize: 12, fontFamily: "'Noto Sans TC', sans-serif" }}>🔍 對帳專用</button>      {auditTh && <>
        <button onClick={() => setAuditTh("all")} style={{ padding: "5px 10px", borderRadius: 7, border: auditTh === "all" ? "2px solid #3D2B1F" : "1.5px solid #D4C5A9", background: auditTh === "all" ? "#F0E8D8" : "#FFFDF5", color: "#3D2B1F", fontWeight: auditTh === "all" ? 700 : 500, fontSize: 12, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>全體</button>
        {THERAPISTS.map(t => (<button key={t.id} onClick={() => setAuditTh(auditTh === t.id ? "all" : t.id)} style={{ width: 32, height: 32, borderRadius: "50%", border: auditTh === t.id ? "3px solid #3D2B1F" : "2px solid transparent", background: t.color, color: "white", fontWeight: 700, fontSize: 11, cursor: "pointer", outline: "none" }}>{t.label}</button>))}
        <button onClick={() => setAuditTh(null)} style={{ padding: "5px 10px", borderRadius: 7, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#8B7355", fontSize: 11, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>✕ 離開對帳</button>
      </>}
      {auditTh && auditTh !== "all" && <span style={{ fontSize: 12, color: "#C2563A", fontWeight: 600 }}>：{TH_MAP[auditTh]?.name}</span>}
    </div>
    <div style={{ display: "flex", gap: 12, marginBottom: 10, padding: "8px 14px", background: "#FFFDF5", borderRadius: 7, border: "1px solid #E0D5C1", fontSize: 14, color: "#5A4A3A", flexWrap: "wrap", alignItems: "center" }}>
      <span>預約：<strong>{stats.t}</strong></span><span>時數：<strong>{stats.m}</strong>分</span><span style={{ color: "#2E7D6F" }}>班內：<strong>{stats.on}</strong></span><span style={{ color: "#C2563A" }}>班外：<strong>{stats.off}</strong></span><span style={{ color: "#5B6ABF" }}>自轉：<strong>{stats.sr}</strong></span>
      <button onClick={() => setShowPrint(true)} style={{ marginLeft: "auto", padding: "5px 14px", borderRadius: 6, border: "1.5px solid #3D2B1F", background: "#FFFDF5", color: "#3D2B1F", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>🖨️ 列印</button>
    </div>
    <div style={{ borderRadius: 9, border: "1px solid #E0D5C1", overflow: "hidden" }}><table style={{ borderCollapse: "collapse", width: "100%", fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}><thead><tr><th style={{ padding: "9px 8px", background: "#3D2B1F", color: "#F5EDDC", width: 55, textAlign: "center", borderRight: "2px solid #5A4A3A" }}>時間</th><th style={{ padding: "9px 8px", background: "#3D2B1F", color: "#F5EDDC", textAlign: "left" }}>預約內容</th><th style={{ padding: "9px 8px", background: "#3D2B1F", color: "#F5EDDC", width: 50, textAlign: "center" }}>開關</th></tr></thead><tbody>
      {SLOTS.map(time => { const isH = time.endsWith(":00"); const isBr = time === "14:00"; const starts = getStarts(time); const all = getAllAt(time); const occ = all.length > 0;
        const auditActive = !!auditTh;
        const hasMyCheckedIn = auditActive && (
          auditTh === "all"
            ? all.some(a => a.checkedIn)
            : all.some(a => a.therapist === auditTh && a.checkedIn)
        );
        const auditBlack = auditActive && !hasMyCheckedIn;
        const fixedClosed2 = isAdminFixedClosed(selDate, time);
        const k = `${ds}-${time}`;
        const closed = mainSlotCfg[k] === true ? false : (fixedClosed2 || mainSlotCfg[k] === false);
        const toggleLabel = closed ? "關" : "開";
        const fState = filterTh && !occ && !closed ? getPeriodStateAt(filterTh, selDate, time, cs) : null;
        const fUnavail = filterTh && !occ && !closed && (fState !== "on" && fState !== "off");
        const fBuf = filterTh && !occ && !closed && fState === "on" && bufferConflict(appts, ds, time, 15, filterTh, null);
        const filterBlack = filterTh && (occ || closed || fUnavail || fBuf);
        const renderApptRow = (aa, isCont) => { if (filterTh) return null; const th = TH_MAP[aa.therapist] || TH_MAP["X"]; return (
          <div key={aa.id} onClick={() => onApptClick(aa)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 10px", cursor: "pointer", borderLeft: aa.checkedIn ? "3px solid #FFD700" : isCont ? `3px solid ${th.color}50` : "3px solid transparent", background: isCont ? `${th.color}07` : "transparent" }}>
            <div style={{ width: 22, height: 22, borderRadius: "50%", background: isCont ? `${th.color}90` : th.color, flexShrink: 0, color: "white", fontWeight: 700, fontSize: 12, display: "flex", alignItems: "center", justifyContent: "center" }}>{thLabel(th)}</div>
            <span style={{ fontWeight: isCont ? 500 : 700, color: isCont ? "#6A5A4A" : "#3D2B1F", fontSize: 14 }}>{aa.patient}</span>
            {isCont && <span style={{ fontSize: 10, color: "#B5A898", flexShrink: 0 }}>（續）</span>}
            {!isCont && aa.note && <span style={{ color: "#8B7355", fontSize: 12, maxWidth: 80, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>({aa.note})</span>}
            {!isCont && aa.reconfirm && <span style={{ fontSize: 12, fontWeight: 700, color: "#2E7D6F" }}>✓再確認</span>}
            <span style={{ color: "#8B7355", fontSize: 12 }}>{aa.chartNum ? `#${aa.chartNum}` : aa.birthday}</span>
            <span style={{ color: "#8B7355", fontSize: 12 }}>{aa.duration}分</span>
            <span style={{ fontSize: 12, fontWeight: 600, padding: "1px 5px", borderRadius: 3, background: "#F5F0E5", color: "#5A4A3A" }}>{getApptTreatLabel(aa)}</span>
            <span style={{ fontSize: 12, fontWeight: 600, padding: "1px 5px", borderRadius: 3, background: aa.onDuty ? "#E6F5EE" : "#FFF0EB", color: aa.onDuty ? "#2E7D6F" : "#C2563A" }}>{aa.onDuty ? "班內" : "班外"}</span>
            <span style={{ fontSize: 12, fontWeight: 600, padding: "1px 5px", borderRadius: 3, background: aa.selfRef ? "#EEEEFF" : "#FFF8E6", color: aa.selfRef ? "#5B6ABF" : "#B8860B" }}>{aa.selfRef ? "自轉" : "非自轉"}</span>
            {aa.checkedIn && <span style={{ fontSize: 12, fontWeight: 700, color: "#FFD700" }}>✓到</span>}
          </div>); };
        return (<tr key={time} style={{ cursor: "pointer", ...(isBr ? { borderTop: "3px solid #C2563A" } : {}) }}><td onClick={() => !filterBlack && !auditBlack && onCellClick(selDate, time)} style={{ padding: "3px 8px", textAlign: "center", background: isH ? "#F0E8D8" : "#F8F2E6", borderRight: "2px solid #D4C5A9", borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5", fontWeight: isH ? 700 : 400, color: isH ? "#3D2B1F" : "#8B7355", height: 30 }}>{time}</td>
          <td style={{ padding: 0, minHeight: 30, borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5", background: auditBlack ? "#2A2A2A" : filterBlack ? "#2A2A2A" : closed ? "#2A2A2A" : "#FFFDF5" }}>
            {!filterBlack && !auditBlack && !auditActive && starts.map(as => renderApptRow(as, false))}
            {!filterBlack && !auditBlack && !auditActive && all.filter(aa => aa.time !== time).map(aa => renderApptRow(aa, true))}
            {!filterBlack && !auditBlack && !auditActive && !occ && closed && <div style={{ padding: "0 10px", height: 30, display: "flex", alignItems: "center", fontSize: 13, color: "rgba(255,255,255,0.5)" }}>已關閉</div>}
            {!filterBlack && !auditBlack && !auditActive && !occ && !closed && <div onClick={() => onCellClick(selDate, time)} style={{ padding: "0 10px", height: 30, display: "flex", alignItems: "center", fontSize: 13, color: "#C4B49A", cursor: "pointer" }}
              onMouseEnter={e => e.currentTarget.style.color = "#8B7355"} onMouseLeave={e => e.currentTarget.style.color = "#C4B49A"}>可預約</div>}
            {(auditBlack || filterBlack) && <div style={{ height: 30 }} />}
            {auditActive && hasMyCheckedIn && (auditTh === "all" ? all.filter(a => a.checkedIn) : all.filter(a => a.therapist === auditTh && a.checkedIn)).map(as => renderApptRow(as, false))}
          </td>
          <td style={{ textAlign: "center", borderTop: isH ? "1px solid #D4C5A9" : "1px solid #EDE5D5" }}>
            <button onClick={() => toggleSlot(time)} style={{ padding: "2px 8px", borderRadius: 4, border: "none", cursor: "pointer", background: closed ? "#EDE5D5" : "#3D2B1FDD", color: closed ? "#B5A898" : "white", fontSize: 9, fontWeight: 600, fontFamily: "'Noto Sans TC', sans-serif" }}>{toggleLabel}</button>
          </td>
        </tr>); })}</tbody></table></div>
    {showPrint && (
      <div style={{ position: "fixed", inset: 0, zIndex: 1200, background: "white", overflowY: "auto" }}>
        <style>{`
          @media print {
            body > *:not(#print-portal) { display: none !important; }
            #print-portal { display: block !important; filter: grayscale(100%); padding: 0; }
            .no-print { display: none !important; }
            @page { size: A4 portrait; margin: 8mm 10mm; }
          }
        `}</style>
        <div id="print-root" style={{ padding: "16px 20px", maxWidth: 780, margin: "0 auto" }}>
          <div className="no-print" style={{ display: "flex", gap: 10, marginBottom: 16 }}>
            <button onClick={() => {
              const src = document.getElementById("print-root");
              const clone = src.cloneNode(true);
              clone.id = "print-portal";
              // Remove no-print buttons from clone
              clone.querySelectorAll(".no-print").forEach(el => el.remove());
              document.body.appendChild(clone);
              window.print();
              document.body.removeChild(clone);
            }} style={{ padding: "10px 28px", borderRadius: 8, border: "none", background: "#3D2B1F", color: "white", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>🖨️ 列印此頁</button>
            <button onClick={() => setShowPrint(false)} style={{ padding: "10px 20px", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "white", color: "#5A4A3A", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>✕ 關閉</button>
          </div>
          {/* Header */}
          <div style={{ display: "flex", alignItems: "baseline", gap: 14, marginBottom: 6 }}>
            <div style={{ fontSize: 16, fontWeight: 700, fontFamily: "'Noto Sans TC', sans-serif", color: "#1A1A1A" }}>徒手治療預約 — 日報表</div>
            <div style={{ fontSize: 13, color: "#444" }}>{printContent.dateLabel}</div>
            <div style={{ fontSize: 13, color: "#444", marginLeft: "auto" }}>預約 {stats.t} 筆・{stats.m} 分</div>
          </div>
          {/* Two-column print layout */}
          {(() => {
            const ROW_H = 20; // fixed height for every row in both columns
            const morningRows = printContent.rows.filter(r => toM(r.time) < toM("14:00"));
            const MORNING_SLOTS = 14; // fixed: 8:30–11:45 = 14 slots
            const spacerH = 14 * ROW_H + 10;
            const renderLeftRow = (r, i) => {
              const isH = r.time.endsWith(":00");
              const isBr = r.time === "14:00";
              const bg = r.type === "closed" ? "#1A1A1A" : "white";
              const bdTop = isBr ? "2.5px solid #555" : isH ? "1px solid #888" : "1px solid #ddd";
              return (
                <tr key={i} style={{ borderTop: bdTop }}>
                  <td style={{ padding: "0 4px", textAlign: "center", fontWeight: isH ? 700 : 400, color: r.type === "closed" ? "rgba(255,255,255,0.5)" : isH ? "#111" : "#555", fontSize: 11, background: r.type === "closed" ? "#1A1A1A" : isH ? "#EDEAD8" : "white", borderRight: "1px solid #bbb", whiteSpace: "nowrap", height: ROW_H, lineHeight: `${ROW_H}px` }}>{r.time}</td>
                  <td style={{ padding: "0 6px", background: bg, height: ROW_H, maxHeight: ROW_H, overflow: "hidden", verticalAlign: "middle" }}>
                    {r.type === "appt" && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "nowrap", overflow: "hidden" }}>
                        <span style={{ display: "inline-block", width: 14, height: 14, borderRadius: "50%", background: r.color, color: "white", textAlign: "center", lineHeight: "14px", fontSize: 9, fontWeight: 700, flexShrink: 0 }}>{r.thLabel}</span>
                        <strong style={{ fontSize: 12, whiteSpace: "nowrap" }}>{r.patient}</strong>
                        {r.isCont ? <span style={{ fontSize: 10, color: "#888" }}>（續）</span> : <>
                          <span style={{ color: "#555", fontSize: 10, whiteSpace: "nowrap" }}>{r.chartNum ? `#${r.chartNum}` : r.birthday}</span>
                          <span style={{ fontSize: 10, color: "#444", whiteSpace: "nowrap" }}>{r.duration}分</span>
                          <span style={{ fontSize: 10, color: "#333", background: "#eee", padding: "0 3px", borderRadius: 2, whiteSpace: "nowrap" }}>{r.ttLabel.replace("徒手治療","徒手").replace("體外震波","震波").replace("高能雷射","雷射").replace("震波雷射各半","震雷半")}</span>
                          <span style={{ fontSize: 10, color: r.onDuty ? "#2E7D6F" : "#C2563A", fontWeight: 600, whiteSpace: "nowrap" }}>{r.onDuty ? "內" : "外"}</span>
                          {r.note && <span style={{ fontSize: 10, color: "#888", whiteSpace: "nowrap" }}>（{r.note}）</span>}
                        </>}
                      </span>
                    )}
                    {r.type === "closed" && <span style={{ fontSize: 10, color: "rgba(255,255,255,0.4)" }}>未開放</span>}
                  </td>
                </tr>
              );
            };
            const renderRightRow = (r, i) => {
              const isH = r.time.endsWith(":00");
              const bg = r.type === "closed" ? "#1A1A1A" : "white";
              const bdTop = isH ? "1px solid #888" : "1px solid #ddd";
              return (
                <tr key={i} style={{ borderTop: bdTop }}>
                  <td style={{ padding: "0 4px", textAlign: "center", fontWeight: isH ? 700 : 400, color: r.type === "closed" ? "rgba(255,255,255,0.5)" : isH ? LU_COLOR : "#555", fontSize: 11, background: r.type === "closed" ? "#1A1A1A" : isH ? "#E8F5F0" : "white", borderRight: `1px solid ${LU_COLOR}60`, whiteSpace: "nowrap", height: ROW_H, lineHeight: `${ROW_H}px` }}>{r.time}</td>
                  <td style={{ padding: "0 6px", background: bg, height: ROW_H, maxHeight: ROW_H, overflow: "hidden", verticalAlign: "middle" }}>
                    {r.type === "appt" && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "nowrap", overflow: "hidden" }}>
                        <span style={{ display: "inline-block", width: 14, height: 14, borderRadius: "50%", background: LU_COLOR, color: "white", textAlign: "center", lineHeight: "14px", fontSize: 9, fontWeight: 700, flexShrink: 0 }}>盧</span>
                        <strong style={{ fontSize: 12, whiteSpace: "nowrap" }}>{r.patient}</strong>
                        {r.isCont ? <span style={{ fontSize: 10, color: "#888" }}>（續）</span> : <>
                          <span style={{ color: "#555", fontSize: 10, whiteSpace: "nowrap" }}>{r.chartNum ? `#${r.chartNum}` : r.birthday}</span>
                          <span style={{ fontSize: 10, color: "#444", whiteSpace: "nowrap" }}>{r.duration}分</span>
                          {r.note && <span style={{ fontSize: 10, color: "#888", whiteSpace: "nowrap" }}>({r.note})</span>}
                        </>}
                      </span>
                    )}
                    {r.type === "closed" && <span style={{ fontSize: 10, color: "rgba(255,255,255,0.4)" }}>未開放</span>}
                  </td>
                </tr>
              );
            };
            return (
              <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                {/* LEFT */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: "#555", marginBottom: 3, borderBottom: "1px solid #ccc", paddingBottom: 2 }}>一般預約</div>
                  <table style={{ borderCollapse: "collapse", width: "100%", fontFamily: "'Noto Sans TC', sans-serif", fontSize: 12, tableLayout: "fixed" }}>
                    <colgroup><col style={{ width: "16%" }} /><col style={{ width: "84%" }} /></colgroup>
                    <tbody>{printContent.rows.map(renderLeftRow)}</tbody>
                  </table>
                </div>
                {/* RIGHT */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: LU_COLOR, marginBottom: 3, borderBottom: `1px solid ${LU_COLOR}`, paddingBottom: 2 }}>盧獨立時段（14:00 – 20:45）</div>
                  <div style={{ height: spacerH }} />
                  <table style={{ borderCollapse: "collapse", width: "100%", fontFamily: "'Noto Sans TC', sans-serif", fontSize: 12, tableLayout: "fixed" }}>
                    <colgroup><col style={{ width: "16%" }} /><col style={{ width: "84%" }} /></colgroup>
                    <tbody>{printContent.luRows.map(renderRightRow)}</tbody>
                  </table>
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    )}
  </div>);
}

/* ═══════════════════════════════════════════ Admin Lookup ═══════════════════════════════════════════ */
function AdminLookup({ appts, luAppts, onApptClick, onLuApptClick }) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState("chart"); // "chart" | "bday" | "name"
  const [pickerList, setPickerList] = useState(null); // null | [{patient, chartNum, birthday, idNum}] distinct patients
  const q = query.trim();

  const results = useMemo(() => {
    if (q.length < 1) return [];
    const all = [
      ...appts.map(a => ({ ...a, sys: "main" })),
      ...luAppts.map(a => ({ ...a, sys: "lu" }))
    ];
    if (mode === "chart") return all.filter(a => a.chartNum && a.chartNum.toString().includes(q)).sort(sortByDateTime);
    if (mode === "bday") return all.filter(a => a.birthday && a.birthday.includes(q.replace(/\D/g,""))).sort(sortByDateTime);
    if (mode === "name") return all.filter(a => a.patient && a.patient.includes(q)).sort(sortByDateTime);
    return [];
  }, [q, mode, appts, luAppts]);

  // Distinct patients from results (for picker when multiple patients)
  const distinctPatients = useMemo(() => {
    const seen = new Set();
    return results.filter(a => {
      const key = a.chartNum || a.patient;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  }, [results]);

  // Filtered results for selected patient
  const [selPatient, setSelPatient] = useState(null); // chartNum key
  const displayResults = useMemo(() => {
    if (!selPatient) return results;
    return results.filter(a => (a.chartNum || a.patient) === selPatient);
  }, [results, selPatient]);

  // Auto-show picker when multiple distinct patients found
  useEffect(() => {
    setSelPatient(null);
    setPickerList(null);
  }, [query, mode]);

  const handlePrint = () => { /* same as before */
    const rows = displayResults;
    const future = rows.filter(a => a.date >= fd(new Date()));
    if (!future.length) return;
    const name = rows[0]?.patient || "查詢結果";
    const printHtml = `<html><head><meta charset="utf-8"><title>查詢結果</title>
      <style>body{font-family:'Noto Sans TC',sans-serif;font-size:12px;padding:16px}h2{font-size:16px;margin-bottom:8px}table{width:100%;border-collapse:collapse}th{background:#F5F0E5;padding:5px 8px;text-align:left;border-bottom:2px solid #C4A882;font-size:11px}td{padding:5px 8px;border-bottom:1px solid #EDE5D5;font-size:12px}.section{font-size:11px;font-weight:700;padding:4px 8px;background:#E8F5F0;margin-top:10px}</style></head>
      <body><h2>查詢結果：${name}</h2>
      <div class="section">今日起的預約（${future.length} 筆）</div>
      <table><thead><tr><th>日期</th><th>時間</th><th>患者</th><th>病歷號</th><th>治療師</th><th>時長</th><th>項目</th><th>班別</th><th>轉介</th><th>狀態</th></tr></thead><tbody>
      ${future.map(a => { const isLu = a.sys==="lu"; const th2 = isLu ? null : (TH_MAP[a.therapist]||TH_MAP["X"]); const thName = isLu ? "盧獨立" : (th2?.name||""); const badges = [a.checkedIn?'✓到':'', a.reconfirm?'再確認':''].filter(Boolean).join(' '); return `<tr><td>${a.date}</td><td>${a.time}</td><td><b>${a.patient}</b></td><td>${a.chartNum?'#'+a.chartNum:''}</td><td>${thName}</td><td>${a.duration}分</td><td>${getApptTreatLabel(a)}</td><td>${isLu?"班外":(a.onDuty?"班內":"班外")}</td><td>${a.selfRef?"自轉":"非自轉"}</td><td>${badges}</td></tr>`; }).join('')}
      </tbody></table></body></html>`;
    const win = window.open("","_blank"); win.document.write(printHtml); win.document.close(); win.print();
  };

  const inp = { width: "100%", padding: "10px 14px", borderRadius: 8, border: "1.5px solid #D4C5A9", fontSize: 15, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", boxSizing: "border-box" };

  const renderRows = (list, isPast) => list.map(a => {
    const isLu = a.sys === "lu";
    const th = isLu ? null : (TH_MAP[a.therapist] || TH_MAP["X"]);
    return (<div key={a.id} onClick={() => isLu ? onLuApptClick(a) : onApptClick(a)} style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", borderBottom: "1px solid #F0EBE0", cursor: "pointer", background: "white", opacity: isPast ? 0.6 : 1 }} onMouseEnter={e => e.currentTarget.style.background = "#FFFDF5"} onMouseLeave={e => e.currentTarget.style.background = "white"}>
      {isLu ? <div style={{ width: 26, height: 26, borderRadius: "50%", background: LU_COLOR, color: "white", fontWeight: 700, fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>盧</div>
        : <div style={{ width: 26, height: 26, borderRadius: "50%", background: th.color, color: "white", fontWeight: 700, fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{thLabel(th)}</div>}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 700, fontSize: 14 }}>{a.patient} <span style={{ fontWeight: 400, color: "#8B7355", fontSize: 12 }}>#{a.chartNum}</span>{a.reconfirm && <span style={{ marginLeft: 5, fontSize: 10, background: "#EEEEFF", color: "#5B6ABF", padding: "1px 5px", borderRadius: 3, fontWeight: 600 }}>再確認</span>}</div>
        <div style={{ fontSize: 12, color: "#8B7355" }}>{a.date} {a.time} · {a.duration}分 · {getApptTreatLabel(a)} · {isLu ? "盧獨立" : (a.onDuty ? "班內" : "班外")}</div>
      </div>
      {a.checkedIn && <span style={{ fontSize: 11, fontWeight: 700, color: "#2E7D6F", background: "#E8F5F0", padding: "2px 8px", borderRadius: 4 }}>✓到</span>}
    </div>);
  });

  const today = fd(new Date());
  const future = displayResults.filter(a => a.date >= today);
  const past = displayResults.filter(a => a.date < today);

  return (<div>
    {/* Mode tabs */}
    <div style={{ display: "flex", gap: 5, marginBottom: 10 }}>
      {[{ k: "chart", l: "📋 病歷號" }, { k: "name", l: "👤 姓名" }, { k: "bday", l: "🎂 生日" }].map(m => (
        <button key={m.k} onClick={() => { setMode(m.k); setQuery(""); }} style={{ flex: 1, padding: "7px 0", borderRadius: 7, border: mode === m.k ? "2px solid #C2563A" : "1.5px solid #D4C5A9", background: mode === m.k ? "#FFF0EB" : "#FFFDF5", color: mode === m.k ? "#C2563A" : "#5A4A3A", fontWeight: mode === m.k ? 700 : 500, fontSize: 13, cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif" }}>{m.l}</button>
      ))}
    </div>
    <input value={query} onChange={e => setQuery(mode === "bday" ? fmtBdayInput(e.target.value) : e.target.value)} placeholder={mode === "chart" ? "輸入病歷號（支援模糊搜尋）" : mode === "name" ? "輸入姓名（支援模糊搜尋）" : "輸入生日（六或七碼，如 800515）"} style={inp} maxLength={mode === "bday" ? 7 : 50} />
    {/* Multi-patient picker */}
    {q.length >= 1 && distinctPatients.length > 1 && !selPatient && (
      <div style={{ marginTop: 10, borderRadius: 8, border: "1px solid #E0D5C1", overflow: "hidden" }}>
        <div style={{ padding: "6px 12px", background: "#FFF8E6", borderBottom: "1px solid #E0D5C1", fontSize: 12, color: "#B8860B", fontWeight: 600 }}>找到 {distinctPatients.length} 位患者，請選擇：</div>
        {distinctPatients.map((a, i) => (<button key={i} onClick={() => setSelPatient(a.chartNum || a.patient)} style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", borderBottom: "1px solid #F0EBE0", background: "white", cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif", fontSize: 13, border: "none" }} onMouseEnter={e => e.currentTarget.style.background="#FFFDF5"} onMouseLeave={e => e.currentTarget.style.background="white"}>
          <strong>{a.patient}</strong> {a.chartNum && <span style={{ color: "#8B7355" }}>#{a.chartNum}</span>} <span style={{ color: "#B5A898", fontSize: 11 }}>生日 {a.birthday}</span>
        </button>))}
      </div>
    )}
    {/* Results */}
    {(displayResults.length > 0 && (distinctPatients.length === 1 || selPatient)) && (
      <div style={{ borderRadius: 9, border: "1px solid #E0D5C1", overflow: "hidden", marginTop: 10 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 12px", background: "#F8F4EE", borderBottom: "1px solid #E0D5C1" }}>
          <span style={{ fontSize: 12, color: "#5A4A3A", fontWeight: 600 }}>{displayResults[0]?.patient} — 共 {displayResults.length} 筆</span>
          <div style={{ display: "flex", gap: 6 }}>
            {selPatient && <button onClick={() => setSelPatient(null)} style={{ padding: "4px 10px", borderRadius: 5, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", cursor: "pointer", fontSize: 12 }}>← 返回</button>}
            <button onClick={handlePrint} style={{ padding: "4px 10px", borderRadius: 5, border: "1.5px solid #3D2B1F", background: "#FFFDF5", color: "#3D2B1F", cursor: "pointer", fontWeight: 600, fontSize: 12 }}>🖨️ 列印</button>
          </div>
        </div>
        {future.length > 0 && (<><div style={{ padding: "5px 12px", background: "#F0F8F0", borderBottom: "1px solid #E0D5C1", fontSize: 12, fontWeight: 700, color: "#2E7D6F" }}>📅 今日起的預約（{future.length} 筆）— 點擊可管理</div>{renderRows(future, false)}</>)}
        {past.length > 0 && (<><div style={{ padding: "5px 12px", background: "#F8F4EE", borderBottom: "1px solid #E0D5C1", fontSize: 12, fontWeight: 700, color: "#8B7355" }}>🗂 歷史紀錄（{past.length} 筆）— 點擊可管理</div>{renderRows(past, true)}</>)}
      </div>
    )}
    {q.length >= 1 && results.length === 0 && <div style={{ textAlign: "center", padding: "24px 0", color: "#8B7355" }}><div style={{ fontSize: 32 }}>📭</div><p style={{ fontSize: 14, margin: "6px 0 0" }}>查無資料</p></div>}
  </div>);
}


function LuAdminDayView({ appts, selDate, onCellClick, onApptClick, luSlotCfg, setLuSlotCfg }) {
  const ds = fd(selDate); const dayA = useMemo(() => appts.filter(a => a.date === ds), [appts, ds]);
  const getStart = useCallback(time => dayA.find(a => a.time === time), [dayA]);
  const getAt = useCallback(time => { const m = toM(time); return dayA.find(a => m >= toM(a.time) && m < toM(a.time) + a.duration); }, [dayA]);
  const toggleSlot = (time) => {
    const k = `${ds}-${time}`;
    if (isLuDefaultClosed(ds, time)) {
      // Default-closed: toggle open(true) ↔ default(undefined)
      setLuSlotCfg(prev => ({ ...prev, [k]: prev[k] === true ? undefined : true }));
    } else {
      setLuSlotCfg(prev => ({ ...prev, [k]: prev[k] === false ? undefined : false }));
    }
  };
  const stats = useMemo(() => ({ t: dayA.length, m: dayA.reduce((s, a) => s + a.duration, 0) }), [dayA]);

  return (<div>
    <div style={{ display: "flex", gap: 12, marginBottom: 10, padding: "8px 14px", background: "#F8FDFB", borderRadius: 7, border: `1px solid ${LU_COLOR}30`, fontSize: 17, color: "#5A4A3A", flexWrap: "wrap", alignItems: "center" }}>
      <span style={{ fontWeight: 700, color: LU_COLOR }}>盧獨立時段</span><span>預約：<strong>{stats.t}</strong></span><span>時數：<strong>{stats.m}</strong>分</span>
      <span style={{ marginLeft: "auto", fontSize: 13, color: "#8B7355" }}>點「開/關」切換時段開放</span>
    </div>
    <div style={{ borderRadius: 9, border: `1px solid ${LU_COLOR}30`, overflow: "hidden" }}><table style={{ borderCollapse: "collapse", width: "100%", fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}><thead><tr><th style={{ padding: "9px 8px", background: LU_COLOR, color: "white", width: 55, textAlign: "center", borderRight: `2px solid ${LU_COLOR}` }}>時間</th><th style={{ padding: "9px 8px", background: LU_COLOR, color: "white", textAlign: "left" }}>預約 / 時段控制</th><th style={{ padding: "9px 8px", background: LU_COLOR, color: "white", width: 50, textAlign: "center" }}>開關</th></tr></thead><tbody>
      {LU_SLOTS.map(time => { const isH = time.endsWith(":00"); const as = getStart(time); const aa = getAt(time); const occ = !!aa; const closed = isLuSlotClosed(ds, time, luSlotCfg);
        return (<tr key={time} style={{ cursor: "pointer" }}><td style={{ padding: "3px 8px", textAlign: "center", background: isH ? "#E8F5F0" : "#F2FAF7", borderRight: `2px solid ${LU_COLOR}30`, borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8", fontWeight: isH ? 700 : 400, color: isH ? LU_COLOR : "#6BA898", height: 38 }}>{time}</td>
          <td onClick={() => occ ? onApptClick(aa) : !closed && onCellClick(selDate, time)} style={{ padding: 0, height: 30, borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8", background: closed ? "#F5F0E5" : occ ? `${LU_COLOR}10` : "#F8FDFB" }}
            onMouseEnter={e => { if (!occ && !closed) e.currentTarget.style.background = "#DDF0E8"; }} onMouseLeave={e => { if (!occ && !closed) e.currentTarget.style.background = "#F8FDFB"; }}>
            {as && <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 10px", height: "100%", borderLeft: as.checkedIn ? "3px solid #FFD700" : "3px solid transparent" }}><div style={{ width: 26, height: 26, borderRadius: "50%", background: LU_COLOR, flexShrink: 0, color: "white", fontWeight: 700, fontSize: 13, display: "flex", alignItems: "center", justifyContent: "center" }}>盧</div><span style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 14 }}>{as.patient}</span>{as.note && <span style={{ color: "#8B7355", fontSize: 12, maxWidth: 90, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>({as.note})</span>}<span style={{ color: "#8B7355", fontSize: 13 }}>{as.chartNum ? `#${as.chartNum}` : as.birthday}</span><span style={{ color: "#8B7355", fontSize: 13 }}>{as.duration}分</span>{as.checkedIn && <span style={{ fontSize: 12, fontWeight: 700, color: "#FFD700" }}>✓到</span>}</div>}
            {occ && !as && <div style={{ padding: "0 10px", height: "100%", display: "flex", alignItems: "center" }}><span style={{ fontSize: 12, color: `${LU_COLOR}88` }}>{aa.patient} 治療中</span></div>}
            {!occ && closed && <div style={{ padding: "0 10px", height: "100%", display: "flex", alignItems: "center", fontSize: 16, color: "#B5A898" }}>已關閉</div>}
            {!occ && !closed && <div style={{ padding: "0 10px", height: "100%", display: "flex", alignItems: "center", fontSize: 16, color: "#88CCB8" }}>可預約</div>}
          </td>
          <td style={{ textAlign: "center", borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8" }}>
            <button onClick={() => toggleSlot(time)} style={{ padding: "2px 8px", borderRadius: 4, border: "none", cursor: "pointer", background: closed ? "#EDE5D5" : `${LU_COLOR}DD`, color: closed ? "#B5A898" : "white", fontSize: 12, fontWeight: 600, fontFamily: "'Noto Sans TC', sans-serif" }}>{closed ? "關" : "開"}</button>
          </td></tr>); })}</tbody></table></div></div>);
}

/* ═══════════════════════════════════════════ Shift Editor ═══════════════════════════════════════════ */
/* ═══════════════════════════════════════════ Admin 盧老師 Week Grid ═══════════════════════════════════════════ */
function LuAdminWeekGrid({ appts, selDate, onCellClick, onApptClick, luSlotCfg }) {
  const wd = useMemo(() => luWeekDates(selDate), [selDate]);
  const dsArr = useMemo(() => wd.map(d => fd(d)), [wd]);
  const todayStr = useMemo(() => fd(new Date()), []);
  const LU_WDAY = ["週一", "週二", "週四"];
  const getStart = useCallback((ds, t) => appts.find(a => a.date === ds && a.time === t), [appts]);
  const getAt = useCallback((ds, t) => { const m = toM(t); return appts.find(a => a.date === ds && m >= toM(a.time) && m < toM(a.time) + a.duration); }, [appts]);
  return (<div style={{ overflowX: "auto", borderRadius: 9, border: `1px solid ${LU_COLOR}40` }}><table style={{ borderCollapse: "collapse", width: "100%", minWidth: 320, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>
    <thead><tr><th style={{ padding: "7px 3px", background: LU_COLOR, color: "white", position: "sticky", left: 0, zIndex: 10, minWidth: 42, width: 42, borderRight: `2px solid ${LU_COLOR}`, fontSize: 13 }}>時間</th>
      {wd.map((date, di) => { const isT = dsArr[di] === todayStr; return (<th key={di} style={{ padding: "5px 2px", background: isT ? "#1D8068" : LU_COLOR, color: "white", borderLeft: `1px solid ${LU_COLOR}88`, fontSize: 12, minWidth: 80, width: "33%" }}><div>{`${date.getMonth() + 1}/${date.getDate()}`}</div><div style={{ fontSize: 12, color: isT ? "#A0E8D0" : "#88CCB8", marginTop: 1 }}>{LU_WDAY[di]}{isT && " 今"}</div></th>); })}</tr></thead>
    <tbody>{LU_SLOTS.map((time) => { const isH = time.endsWith(":00"); return (<tr key={time}><td style={{ padding: "1px 2px", textAlign: "center", background: isH ? "#E8F5F0" : "#F2FAF7", position: "sticky", left: 0, zIndex: 5, borderRight: `2px solid ${LU_COLOR}40`, borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8", fontWeight: isH ? 700 : 400, color: isH ? LU_COLOR : "#6BA898", fontSize: isH ? 13 : 12, height: 28 }}>{time}</td>
      {wd.map((date, di) => {
        const ds = dsArr[di]; const as = getStart(ds, time); const aa = getAt(ds, time); const occ = !!aa;
        const closed = isLuSlotClosed(ds, time, luSlotCfg);
        return (<td key={di} onClick={() => occ ? onApptClick(aa) : !closed && onCellClick(date, time)}
          style={{ borderLeft: "1px solid #E0EDE8", borderTop: isH ? `1px solid ${LU_COLOR}30` : "1px solid #E0EDE8", padding: 0, height: 28, cursor: occ || !closed ? "pointer" : "default", position: "relative", background: closed ? "#F0EBE0" : occ ? `${LU_COLOR}15` : "#F8FDFB" }}
          onMouseEnter={e => { if (!occ && !closed) e.currentTarget.style.background = "#DDF0E8"; }} onMouseLeave={e => { if (!occ && !closed) e.currentTarget.style.background = "#F8FDFB"; }}>
          {as && (<div style={{ position: "absolute", top: 1, left: 1, right: 1, height: (as.duration / 15) * 28 - 2, background: `linear-gradient(135deg, ${LU_COLOR}EE, ${LU_COLOR}AA)`, borderRadius: 3, zIndex: 2, padding: "1px 3px", color: "white", fontSize: 14, fontWeight: 600, overflow: "hidden", display: "flex", flexDirection: "column", border: as.checkedIn ? "2px solid #FFD700" : "none" }}>
            <span>{as.patient.slice(0, 3)}</span>
            {as.duration >= 30 && <span style={{ fontSize: 12, opacity: 0.75 }}>{as.duration}m</span>}
          </div>)}
          {closed && !occ && <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, color: "#B5A898" }}>關</div>}
        </td>);
      })}</tr>); })}</tbody>
  </table></div>);
}

function ShiftEditor({ customShifts, setCustomShifts }) {
  const [selTh, setSelTh] = useState("A"); const [month, setMonth] = useState(() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}`; });
  const [y, mo] = month.split("-").map(Number); const dim = new Date(y, mo, 0).getDate(); const fDow = new Date(y, mo - 1, 1).getDay();
  // Mon-based offset: Mon=0, Tue=1 ... Sat=5; Sun skipped
  const startOffset = (fDow + 6) % 7; // cells before first Monday of the grid
  const dates = useMemo(() => Array.from({ length: dim }, (_, i) => { const d = new Date(y, mo - 1, i + 1); return { date: d, ds: fd(d), dow: d.getDay() }; }).filter(({ dow }) => dow !== 0), [y, mo, dim]);
  const getShift = (ds, date) => { const k = `${selTh}-${ds}`; return customShifts[k] !== undefined ? customShifts[k] : EMPTY_SHIFT; };
  const cycle = (ds, pk) => { const k = `${selTh}-${ds}`, cur = [...getShift(ds, new Date(ds))]; const hasOn = cur.includes(pk), hasOff = cur.includes(pk + "o"); let next; if (!hasOn && !hasOff) next = [...cur, pk]; else if (hasOn) { next = cur.filter(c => c !== pk); next.push(pk + "o"); } else next = cur.filter(c => c !== pk + "o"); setCustomShifts(prev => ({ ...prev, [k]: next })); };
  const th = TH_MAP[selTh];
  return (<div>
    <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap", alignItems: "center" }}>
      <div style={{ display: "flex", gap: 4 }}>{THERAPISTS.map(t => (<button key={t.id} onClick={() => setSelTh(t.id)} style={{ width: 36, height: 36, borderRadius: "50%", cursor: "pointer", background: selTh === t.id ? t.color : `${t.color}20`, color: selTh === t.id ? "white" : t.color, border: selTh === t.id ? `2px solid ${t.color}` : "2px solid transparent", fontWeight: 700, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>{thLabel(t)}</button>))}</div>
      <input type="month" value={month} onChange={e => setMonth(e.target.value)} style={{ padding: "6px 10px", borderRadius: 7, border: "1.5px solid #D4C5A9", fontSize: 13, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none" }} />
      <button onClick={() => { const u = {}; dates.forEach(({ ds }) => { u[`${selTh}-${ds}`] = []; }); setCustomShifts(prev => ({ ...prev, ...u })); }} style={{ padding: "6px 12px", borderRadius: 6, border: "1.5px solid #C2563A", background: "#FFF0EB", color: "#C2563A", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>全月清除</button>
    </div>
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, padding: "8px 14px", background: `${th.color}12`, borderRadius: 8, border: `1.5px solid ${th.color}30` }}><div style={{ width: 28, height: 28, borderRadius: "50%", background: th.color, color: "white", fontWeight: 700, fontSize: 14, display: "flex", alignItems: "center", justifyContent: "center" }}>{th.id}</div><span style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 17 }}>{th.name}</span><span style={{ fontSize: 13, color: "#8B7355", marginLeft: "auto" }}>無班 → 班內 → 班外 → 無班</span></div>
    <div style={{ display: "flex", gap: 14, marginBottom: 10, fontSize: 14, color: "#5A4A3A" }}><span style={{ display: "flex", alignItems: "center", gap: 4 }}><span style={{ display: "inline-block", width: 16, height: 16, borderRadius: 3, background: `${th.color}DD` }} /> 班內</span><span style={{ display: "flex", alignItems: "center", gap: 4 }}><span style={{ display: "inline-block", width: 16, height: 16, borderRadius: 3, background: `${th.color}40` }} /> 班外</span><span style={{ display: "flex", alignItems: "center", gap: 4 }}><span style={{ display: "inline-block", width: 16, height: 16, borderRadius: 3, background: "#EDE5D5" }} /> 無班</span></div>
    <div style={{ background: "#FFFDF5", borderRadius: 10, border: "1px solid #E0D5C1", overflow: "hidden" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", background: "#3D2B1F" }}>{["一", "二", "三", "四", "五", "六"].map(d => (<div key={d} style={{ padding: "8px 0", textAlign: "center", color: "#F5EDDC", fontSize: 15, fontWeight: 600 }}>{d}</div>))}</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)" }}>
        {Array.from({ length: startOffset }, (_, i) => (<div key={`e${i}`} style={{ padding: 8, background: "#F8F2E6", borderTop: "1px solid #EDE5D5", borderRight: "1px solid #EDE5D5" }} />))}
        {dates.map(({ date, ds, dow }) => { const shift = getShift(ds, date); const isT = ds === fd(new Date()); return (<div key={ds} style={{ padding: "5px 3px", borderTop: "1px solid #EDE5D5", borderRight: "1px solid #EDE5D5", background: isT ? "#FFF8E6" : "#FFFDF5", minHeight: 72 }}><div style={{ fontSize: 14, fontWeight: isT ? 700 : 400, color: dow === 6 ? "#C2563A" : "#3D2B1F", marginBottom: 3, textAlign: "center" }}>{date.getDate()}</div><div style={{ display: "flex", flexDirection: "column", gap: 2 }}>{[{ k: "m", l: "上午" }, { k: "a", l: "下午" }, { k: "e", l: "晚上" }].map(({ k, l }) => {
          const satLocked = dow === 6 && (k === "a" || k === "e");
          const st = getPeriodState(shift, k); let bg, color; if (satLocked) { bg = "#2A2A2A"; color = "rgba(255,255,255,0.3)"; } else if (st === "on") { bg = `${th.color}DD`; color = "white"; } else if (st === "off") { bg = `${th.color}40`; color = "#3D2B1F"; } else { bg = "#EDE5D5"; color = "#B5A898"; }
          return (<button key={k} onClick={() => !satLocked && cycle(ds, k)} disabled={satLocked} style={{ padding: "2px 0", borderRadius: 3, border: "none", cursor: satLocked ? "not-allowed" : "pointer", background: bg, color, fontSize: 12, fontWeight: 600, fontFamily: "'Noto Sans TC', sans-serif", opacity: satLocked ? 0.6 : 1 }}>{satLocked ? "—" : l}</button>);
        })}</div></div>); })}
      </div>
    </div>
  </div>);
}

/* ═══════════════════════════════════════════ Salary ═══════════════════════════════════════════ */
/* ═══════════════════════════════════════════ Lu Admin Detail (edit/copy/delete/報到) ═══════════════════════════════════════════ */
function LuAdminDetail({ appt, appts, onClose, onDelete, onUpdate, onAlert, onCopyDates, onStartCopy }) {
  const [editing, setEditing] = useState(false);
  const [dur, setDur] = useState(appt.duration); const [patient, setPatient] = useState(appt.patient); const [bday, setBday] = useState(appt.birthday);
  const [chartNum, setChartNum] = useState(appt.chartNum || "");
  const [idNum, setIdNum] = useState(appt.idNum || "");
  const [note, setNote] = useState(appt.note || "");
  const [selfRef, setSelfRef] = useState(appt.selfRef ?? false);
  const sel = { padding: "6px 9px", borderRadius: 7, border: "1.5px solid #D4C5A9", fontSize: 12, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", cursor: "pointer", width: "100%" };

  const doSave = () => { onUpdate(appt.id, { duration: dur, patient, birthday: bday, chartNum, idNum, selfRef, note }); setEditing(false); };
  const save = () => {
    if (!patient.trim()) { onAlert("請輸入患者姓名"); return; }
    if (!luValidRange(appt.time, dur)) { onAlert("超出盧獨立時段"); return; }
    if (luSlotOccupied(appts, appt.date, appt.time, dur, appt.id)) { onAlert("此時段已有預約"); return; }
    doSave();
  };

  return (<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
    <div style={{ background: `${LU_COLOR}12`, border: `1.5px solid ${LU_COLOR}40`, borderRadius: 9, padding: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <div style={{ width: 28, height: 28, borderRadius: "50%", background: LU_COLOR, color: "white", fontWeight: 700, fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center" }}>盧</div>
        <div style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 14 }}>{appt.patient}</div>
        <input value={note} onChange={e => { setNote(e.target.value); }} onBlur={() => onUpdate(appt.id, { note })} placeholder="附註" style={{ padding: "3px 8px", borderRadius: 5, border: "1.5px solid #D4C5A9", fontSize: 12, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", width: 110 }} />
        <div style={{ fontSize: 11, color: "#8B7355" }}>{appt.chartNum ? `#${appt.chartNum}` : appt.birthday}</div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 12 }}><div><span style={{ color: "#8B7355" }}>日期：</span>{appt.date}</div><div><span style={{ color: "#8B7355" }}>時間：</span>{appt.time}</div></div>
    </div>

    {!editing && <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 12, padding: "0 2px" }}>
      <div><span style={{ color: "#8B7355" }}>時長：</span><strong>{appt.duration} 分</strong></div>
      <div><span style={{ color: "#8B7355" }}>轉介：</span><strong style={{ color: appt.selfRef ? "#5B6ABF" : "#B8860B" }}>{appt.selfRef ? "自轉" : "非自轉"}</strong></div>
      <div><span style={{ color: "#8B7355" }}>報到：</span><strong style={{ color: appt.checkedIn ? "#2E7D6F" : "#B5A898" }}>{appt.checkedIn ? "已報到" : "未報到"}</strong></div>
    </div>}

    {editing && <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, padding: "0 2px" }}>
      <div><label style={{ fontSize: 10, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>姓名</label><input value={patient} onChange={e => setPatient(e.target.value)} style={{ ...sel, cursor: "text" }} /></div>
      <div><label style={{ fontSize: 10, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>病歷號</label><input value={chartNum} onChange={e => setChartNum(e.target.value)} style={{ ...sel, cursor: "text" }} /></div>
      <div><label style={{ fontSize: 10, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>生日（民國年月日，六碼或七碼）</label><input value={bday} onChange={e => setBday(fmtBdayInput(e.target.value))} style={{ ...sel, cursor: "text" }} maxLength={7} /></div>
      <div><label style={{ fontSize: 10, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>身分證字號</label><input value={idNum} onChange={e => setIdNum(e.target.value.toUpperCase())} style={{ ...sel, cursor: "text" }} maxLength={10} /></div>
      <div><label style={{ fontSize: 10, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>時長</label><select value={String(dur)} onChange={e => setDur(Number(e.target.value))} style={sel}>{DURATIONS.map(d => <option key={d} value={String(d)}>{d} 分鐘</option>)}</select></div>
      <div><label style={{ fontSize: 10, fontWeight: 600, color: "#5A4A3A", display: "block", marginBottom: 3 }}>自轉／非自轉</label><select value={selfRef ? "self" : "other"} onChange={e => setSelfRef(e.target.value === "self")} style={sel}><option value="self">自轉</option><option value="other">非自轉</option></select></div>
    </div>}

    {!editing && <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
      <button onClick={() => onUpdate(appt.id, { checkedIn: !appt.checkedIn })} style={{ flex: 1, padding: 9, borderRadius: 7, border: appt.checkedIn ? `1.5px solid ${LU_COLOR}` : "1.5px solid #D4C5A9", background: appt.checkedIn ? "#E8F5F0" : "#FFFDF5", color: appt.checkedIn ? LU_COLOR : "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>{appt.checkedIn ? "✅ 報到成功" : "📋 報到"}</button>
      <button onClick={() => setEditing(true)} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>✏️ 編輯</button>
      <button onClick={() => { onStartCopy(appt); onClose(); }} style={{ flex: 1, padding: 9, borderRadius: 7, border: `1.5px solid ${LU_COLOR}`, background: "#E8F5F0", color: LU_COLOR, cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>📋 複製</button>
      <button onClick={() => { onDelete(appt.id); onClose(); }} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #E8C8C0", background: "#FFF5F2", color: "#C2563A", cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>🗑 刪除</button>
    </div>}
    {editing && <div style={{ display: "flex", gap: 6 }}><button onClick={save} style={{ flex: 1, padding: 9, borderRadius: 7, border: "none", background: `linear-gradient(135deg, ${LU_COLOR}, #145A4A)`, color: "white", cursor: "pointer", fontWeight: 600, fontSize: 12, fontFamily: "'Noto Sans TC', sans-serif" }}>✓ 儲存</button><button onClick={() => setEditing(false)} style={{ flex: 1, padding: 9, borderRadius: 7, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 12, fontFamily: "'Noto Sans TC', sans-serif" }}>取消</button></div>}
  </div>);
}

// 115/11/1（西元 2026-11-01）起調價：徒手 300→350／15分、貼紮抽成基準 150→200、震波與震波雷射各半抽成 100→125／份。
// 以預約日期判斷，11/1 以前的舊資料（含 10 月薪資）仍照舊價計算。單純雷射維持 100。
const NEW_PRICE_FROM = "2026-11-01";
const isNewPrice = (date) => !!date && date >= NEW_PRICE_FROM;
const swPayRate = (date) => (isNewPrice(date) ? 125 : 100);
function calcRevenue(dur, tt, date) { return (dur / 15) * (tt === "taping" ? (isNewPrice(date) ? 200 : 150) : (isNewPrice(date) ? 350 : 300)); }
function calcPay(a) {
  if (!a.checkedIn) return 0;
  const treats = getApptTreats(a);
  let total = 0;
  const rate = a.onDuty ? (a.selfRef ? 0.7 : 0.4) : (a.selfRef ? 0.9 : 0.6);
  for (const tt of treats) {
    if (tt === "shockwave") total += getApptSwDoses(a) * swPayRate(a.date);
    else if (tt === "laser") total += getApptLaserDoses(a) * 100;
    else if (tt === "swlaser") total += swPayRate(a.date);
    else if (tt === "manual") total += Math.round(calcRevenue(getApptManualDur(a), "manual", a.date) * rate);
    else if (tt === "taping") total += Math.round(calcRevenue(15, "taping", a.date) * rate);
  }
  return total;
}
function calcPartialPay(a, forType) {
  if (!a.checkedIn) return 0;
  if (forType === "shockwave") return getApptSwDoses(a) * swPayRate(a.date);
  if (forType === "laser") return getApptLaserDoses(a) * 100;
  if (forType === "swlaser") return swPayRate(a.date);
  const dur = forType === "manual" ? getApptManualDur(a) : 15;
  const rate = a.onDuty ? (a.selfRef ? 0.7 : 0.4) : (a.selfRef ? 0.9 : 0.6);
  return Math.round(calcRevenue(dur, forType, a.date) * rate);
}
function calcLuPay(a) {
  if (!a.checkedIn) return 0;
  return Math.round(calcRevenue(a.duration, "manual", a.date) * (a.selfRef ? 0.9 : 0.6));
}

function SalarySummary({ appts, luAppts, cs, onMonthChange }) {
  const [month, setMonth] = useState(() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}`; });
  const [selTh, setSelTh] = useState(null);
  const [showCoDutyDetail, setShowCoDutyDetail] = useState(false);
  const [showTeamDetail, setShowTeamDetail] = useState(false);
  const [salaryUnlocked, setSalaryUnlocked] = useState(false);
  const [salaryPw, setSalaryPw] = useState("");
  const [salaryPwErr, setSalaryPwErr] = useState(false);
  const [salaryViewer, setSalaryViewer] = useState(null); // null | "all" | therapist id
  const SALARY_PWS = { "1321": "all", "0128": "C", "1111": "D", "7412": "B", "0412": "A", "0422": "A", "5992": "E" };

  const [y, mo] = month.split("-").map(Number);
  const monthStart = `${y}-${String(mo).padStart(2, "0")}-01`;
  const monthEnd = `${y}-${String(mo).padStart(2, "0")}-${String(new Date(y, mo, 0).getDate()).padStart(2, "0")}`;

  const monthAppts = useMemo(() => appts.filter(a => a.date >= monthStart && a.date <= monthEnd), [appts, monthStart, monthEnd]);
  const monthLuAppts = useMemo(() => luAppts.filter(a => a.date >= monthStart && a.date <= monthEnd), [luAppts, monthStart, monthEnd]);

  const summaries = useMemo(() => THERAPISTS.map(t => {
    const all = monthAppts.filter(a => a.therapist === t.id);
    const checked = all.filter(a => a.checkedIn);
    const totalPay = checked.reduce((s, a) => s + calcPay(a), 0);
    const manualChecked = checked.filter(a => getApptTreats(a).includes("manual"));
    const tapingChecked = checked.filter(a => getApptTreats(a).includes("taping"));
    const swChecked = checked.filter(a => getApptTreats(a).includes("shockwave"));
    const laserChecked = checked.filter(a => getApptTreats(a).includes("laser"));
    const swlaserChecked = checked.filter(a => getApptTreats(a).includes("swlaser"));
    const swTotalDoses = swChecked.reduce((s, a) => s + getApptSwDoses(a), 0);
    const laserTotalDoses = laserChecked.reduce((s, a) => s + getApptLaserDoses(a), 0);
    return {
      ...t, allCount: all.length, checkedCount: checked.length, totalPay,
      manualCount: manualChecked.length, tapingCount: tapingChecked.length,
      otherCount: swTotalDoses + laserTotalDoses + swlaserChecked.length,
      onCount: manualChecked.filter(a => a.onDuty).length, offCount: manualChecked.filter(a => !a.onDuty).length,
      selfCount: manualChecked.filter(a => a.selfRef).length, nsCount: manualChecked.filter(a => !a.selfRef).length,
      manualMin: manualChecked.reduce((s, a) => s + getApptManualDur(a), 0),
      manualPay: manualChecked.reduce((s, a) => s + calcPartialPay(a, "manual"), 0),
      tapingPay: tapingChecked.reduce((s, a) => s + calcPartialPay(a, "taping"), 0),
      otherPay: swChecked.reduce((s, a) => s + getApptSwDoses(a) * swPayRate(a.date), 0) + laserTotalDoses * 100 + swlaserChecked.reduce((s, a) => s + swPayRate(a.date), 0),
    };
  }), [monthAppts]);

  const luSummary = useMemo(() => {
    const all = monthLuAppts;
    const checked = all.filter(a => a.checkedIn);
    const selfChecked = checked.filter(a => a.selfRef);
    const nsChecked = checked.filter(a => !a.selfRef);
    const totalPay = checked.reduce((s, a) => s + calcLuPay(a), 0);
    return {
      allCount: all.length, checkedCount: checked.length, totalPay,
      selfCount: selfChecked.length, nsCount: nsChecked.length,
      selfPay: selfChecked.reduce((s, a) => s + calcLuPay(a), 0),
      nsPay: nsChecked.reduce((s, a) => s + calcLuPay(a), 0),
      totalMin: checked.reduce((s, a) => s + a.duration, 0),
    };
  }, [monthLuAppts]);

  // Co-duty bonus: for each checked manual therapy, other on-duty therapists get 5% of revenue
  const { teamBonus } = useMemo(() => {
    const team = {};
    THERAPISTS.forEach(t => { team[t.id] = 0; });
    const dateCache = {};
    const getDate2 = (ds) => { if (!dateCache[ds]) dateCache[ds] = new Date(ds); return dateCache[ds]; };
    // 全團分潤：班內徒手 → 所有其他治療師各5%（不限共班）
    monthAppts.filter(a => a.checkedIn && a.onDuty && getApptTreats(a).includes("manual") && a.therapist !== "X").forEach(a => {
      const revenue = calcRevenue(getApptManualDur(a), "manual", a.date);
      THERAPISTS.forEach(t => {
        if (t.id === a.therapist) return;
        team[t.id] += Math.round(revenue * 0.05);
      });
    });
    return { teamBonus: team };
  }, [monthAppts]);

  const selDetail = useMemo(() => {
    if (!selTh) return null;
    if (selTh === "LU") return monthLuAppts.filter(a => a.checkedIn).sort(sortByDateTime);
    return monthAppts.filter(a => a.therapist === selTh && a.checkedIn).sort(sortByDateTime);
  }, [selTh, monthAppts, monthLuAppts]);

  const exportCSV = () => {
    const rows = [["治療師", "日期", "時間", "患者", "生日", "項目", "時長(分)", "班別", "轉介", "收費", "薪資"]];
    THERAPISTS.forEach(t => {
      const detail = monthAppts.filter(a => a.therapist === t.id && a.checkedIn).sort(sortByDateTime);
      detail.forEach(a => {
        const treats = getApptTreats(a);
        let revenue = 0;
        if (treats.includes("manual")) revenue += calcRevenue(getApptManualDur(a), "manual", a.date);
        if (treats.includes("taping")) revenue += calcRevenue(15, "taping", a.date);
        rows.push([t.name, a.date, a.time, a.patient, a.birthday, getApptTreatLabel(a), a.duration, a.onDuty ? "班內" : "班外", a.selfRef ? "自轉" : "非自轉", revenue || "-", calcPay(a)]);
      });
      const s = summaries.find(s2 => s2.id === t.id);
      const total = s ? s.totalPay + (teamBonus[t.id] || 0) : 0;
      rows.push([t.name + " 小計", "", "", "", "", "", "", "", "", "", total]);
      rows.push([]);
    });
    monthLuAppts.filter(a => a.checkedIn).sort(sortByDateTime).forEach(a => {
      const rev = calcRevenue(a.duration, "manual", a.date);
      rows.push(["盧獨立時段", a.date, a.time, a.patient, a.birthday, "徒手", a.duration, "班外", a.selfRef ? "自轉" : "非自轉", rev, calcLuPay(a)]);
    });
    rows.push(["盧獨立 小計", "", "", "", "", "", "", "", "", "", luSummary.totalPay]);
    const csv = rows.map(r => r.map(c => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a2 = document.createElement("a"); a2.href = url; a2.download = `薪資_${month}.csv`; a2.click();
    URL.revokeObjectURL(url);
  };

  const selSummary = selTh === "LU" ? luSummary : summaries.find(s => s.id === selTh);
  const selColor = selTh === "LU" ? LU_COLOR : (TH_MAP[selTh]?.color || "#888");
  const selName = selTh === "LU" ? "盧獨立時段" : (TH_MAP[selTh]?.name || "");

  return (<div>
    {/* Month selector */}
    <div style={{ display: "flex", gap: 10, marginBottom: 14, alignItems: "center", flexWrap: "wrap" }}>
      <input type="month" value={month} onChange={e => { setMonth(e.target.value); setSelTh(null); onMonthChange?.(e.target.value); }}
        style={{ padding: "6px 12px", borderRadius: 7, border: "1.5px solid #D4C5A9", fontSize: 14, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none" }} />
      <span style={{ fontSize: 12, color: "#8B7355" }}>僅計入已報到個案</span>
      {salaryViewer === "all" && <button onClick={exportCSV} style={{ padding: "5px 12px", borderRadius: 6, border: "1.5px solid #2E7D6F", background: "#E6F5EE", color: "#2E7D6F", cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>⬇ 匯出 CSV</button>}
      <div style={{ marginLeft: "auto", display: "flex", gap: 5, alignItems: "center" }}>
        {salaryUnlocked ? (
          <span style={{ fontSize: 11, color: "#2E7D6F", fontWeight: 600 }}>🔓 金額已解鎖 <button onClick={() => setSalaryUnlocked(false)} style={{ marginLeft: 4, padding: "2px 8px", borderRadius: 4, border: "1px solid #D4C5A9", background: "#FFFDF5", color: "#8B7355", cursor: "pointer", fontSize: 10, fontFamily: "'Noto Sans TC', sans-serif" }}>鎖定</button></span>
        ) : (
          <><input type="password" value={salaryPw} onChange={e => { setSalaryPw(e.target.value); setSalaryPwErr(false); }} onKeyDown={e => { if (e.key === "Enter") { const viewer = SALARY_PWS[salaryPw]; if (viewer) { setSalaryUnlocked(true); setSalaryViewer(viewer); setSalaryPw(""); } else { setSalaryPwErr(true); setSalaryPw(""); } } }} placeholder="輸入管理密碼查看金額" style={{ padding: "5px 10px", borderRadius: 6, border: `1.5px solid ${salaryPwErr ? "#C2563A" : "#D4C5A9"}`, fontSize: 12, background: "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", width: 150 }} />
          <button onClick={() => { const viewer = SALARY_PWS[salaryPw]; if (viewer) { setSalaryUnlocked(true); setSalaryViewer(viewer); setSalaryPw(""); } else { setSalaryPwErr(true); setSalaryPw(""); } }} style={{ padding: "5px 10px", borderRadius: 6, border: "none", background: "#3D2B1F", color: "white", cursor: "pointer", fontSize: 12, fontFamily: "'Noto Sans TC', sans-serif" }}>確認</button>
          <button onClick={() => { if (salaryPw === SALARY_PW) { setSalaryUnlocked(true); setSalaryPw(""); } else { setSalaryPwErr(true); setSalaryPw(""); } }} style={{ padding: "5px 12px", borderRadius: 6, border: "none", background: "#3D2B1F", color: "#F5EDDC", cursor: "pointer", fontWeight: 600, fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>🔓 解鎖</button>
          {salaryPwErr && <span style={{ fontSize: 10, color: "#C2563A" }}>密碼錯誤</span>}</>
        )}
      </div>
    </div>

    {/* Overview cards */}
    <div style={{ background: "#FFFDF5", borderRadius: 10, border: "1px solid #E0D5C1", overflow: "hidden", marginBottom: selTh ? 16 : 0 }}>
      <div style={{ background: "#3D2B1F", color: "#F5EDDC", padding: "11px 16px", fontSize: 13, fontWeight: 700 }}>
        {y}年{mo}月 薪資統計
      </div>
      <div style={{ padding: 12, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
        {summaries.filter(s2 => !salaryViewer || salaryViewer === "all" || s2.id === salaryViewer).map(s2 => (
          <div key={s2.id} onClick={() => { setSelTh(selTh === s2.id ? null : s2.id); setShowCoDutyDetail(false); setShowTeamDetail(false); }}
            style={{ border: `1.5px solid ${selTh === s2.id ? s2.color : s2.color + "40"}`, borderRadius: 9, padding: 12, background: selTh === s2.id ? `${s2.color}15` : `${s2.color}08`, cursor: "pointer", transition: "all 0.15s" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 10 }}>
              <div style={{ width: 30, height: 30, borderRadius: "50%", background: s2.color, color: "white", fontWeight: 700, fontSize: 14, display: "flex", alignItems: "center", justifyContent: "center" }}>{s2.id}</div>
              <span style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 13 }}>{s2.name}</span>
              <span style={{ marginLeft: "auto", fontSize: 10, color: "#8B7355" }}>點擊展開 ▾</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5, fontSize: 11 }}>
              <div style={{ color: "#8B7355" }}>總預約</div><div style={{ fontWeight: 700, textAlign: "right" }}>{s2.allCount} 筆</div>
              <div style={{ color: "#2E7D6F" }}>已報到</div><div style={{ fontWeight: 700, textAlign: "right", color: "#2E7D6F" }}>{s2.checkedCount} 筆</div>
              <div style={{ color: "#8B7355" }}>徒手治療</div><div style={{ fontWeight: 600, textAlign: "right" }}>{s2.manualCount} 次 · {s2.manualMin} 分</div>
              <div style={{ color: "#8B7355" }}>貼紮</div><div style={{ fontWeight: 600, textAlign: "right" }}>{s2.tapingCount} 次</div>
              <div style={{ color: "#8B7355" }}>震波/雷射</div><div style={{ fontWeight: 600, textAlign: "right" }}>{s2.otherCount} 份</div>
              {salaryUnlocked && teamBonus[s2.id] > 0 && <><div style={{ color: "#2E7D6F" }}>全團分潤(徒手5%)</div><div style={{ fontWeight: 600, textAlign: "right", color: "#2E7D6F" }}>+${teamBonus[s2.id].toLocaleString()}</div></>}
              <div style={{ gridColumn: "1/3", borderTop: "1px solid #E0D5C1", paddingTop: 8, marginTop: 4 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ color: "#8B7355", fontSize: 12 }}>應發薪資</span>
                  <strong style={{ color: "#C2563A", fontSize: 16 }}>{salaryUnlocked ? `NT$ ${(s2.totalPay + teamBonus[s2.id]).toLocaleString()}` : "🔒 已隱藏"}</strong>
                </div>
              </div>
            </div>
          </div>
        ))}
        {/* 盧老師 card */}
        {(!salaryViewer || salaryViewer === "all" || salaryViewer === "B") && <div onClick={() => setSelTh(selTh === "LU" ? null : "LU")}
          style={{ border: `1.5px solid ${selTh === "LU" ? LU_COLOR : LU_COLOR + "40"}`, borderRadius: 9, padding: 12, background: selTh === "LU" ? `${LU_COLOR}15` : `${LU_COLOR}08`, cursor: "pointer", transition: "all 0.15s" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: "50%", background: LU_COLOR, color: "white", fontWeight: 700, fontSize: 12, display: "flex", alignItems: "center", justifyContent: "center" }}>盧</div>
            <span style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 13 }}>盧獨立時段</span>
            <span style={{ marginLeft: "auto", fontSize: 10, color: "#8B7355" }}>點擊展開 ▾</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5, fontSize: 11 }}>
            <div style={{ color: "#8B7355" }}>總預約</div><div style={{ fontWeight: 700, textAlign: "right" }}>{luSummary.allCount} 筆</div>
            <div style={{ color: "#2E7D6F" }}>已報到</div><div style={{ fontWeight: 700, textAlign: "right", color: "#2E7D6F" }}>{luSummary.checkedCount} 筆</div>
            <div style={{ color: "#8B7355" }}>治療時數</div><div style={{ fontWeight: 600, textAlign: "right" }}>{luSummary.totalMin} 分</div>
            <div style={{ color: "#C2563A" }}>班別</div><div style={{ fontWeight: 600, textAlign: "right", color: "#C2563A" }}>一律班外</div>
            <div style={{ gridColumn: "1/3", borderTop: "1px solid #E0D5C1", paddingTop: 8, marginTop: 4 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ color: "#8B7355", fontSize: 12 }}>應發薪資</span>
                <strong style={{ color: "#C2563A", fontSize: 16 }}>{salaryUnlocked ? `NT$ ${luSummary.totalPay.toLocaleString()}` : "🔒 已隱藏"}</strong>
              </div>
            </div>
          </div>
        </div>}
      </div>
    </div>

    {/* Detail panel */}
    {selTh && selSummary && selDetail && (
      <div style={{ background: "#FFFDF5", borderRadius: 10, border: `1.5px solid ${selColor}40`, overflow: "hidden" }}>
        <div style={{ background: selColor, color: "white", padding: "12px 16px", fontSize: 14, fontWeight: 700, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>{selName} — {y}年{mo}月明細</span>
          <button onClick={() => setSelTh(null)} style={{ background: "rgba(255,255,255,0.2)", border: "none", color: "white", padding: "3px 10px", borderRadius: 5, cursor: "pointer", fontSize: 12 }}>✕</button>
        </div>

        {/* Salary breakdown */}
        <div style={{ padding: "14px 16px", borderBottom: "1px solid #E0D5C1", fontSize: 12 }}>
          <div style={{ fontWeight: 700, color: "#3D2B1F", marginBottom: 10, fontSize: 13 }}>薪資計算明細</div>
          {!salaryUnlocked ? <div style={{ textAlign: "center", padding: "16px 0", color: "#B5A898", fontSize: 13 }}>🔒 金額已隱藏，請輸入管理密碼查看</div> : (
          <div style={{ display: "grid", gridTemplateColumns: "1fr auto auto", gap: "6px 14px", alignItems: "center" }}>
            <div style={{ fontWeight: 600, color: "#5A4A3A", borderBottom: "1px solid #EDE5D5", paddingBottom: 4 }}>類別</div>
            <div style={{ fontWeight: 600, color: "#5A4A3A", textAlign: "right", borderBottom: "1px solid #EDE5D5", paddingBottom: 4 }}>次數</div>
            <div style={{ fontWeight: 600, color: "#5A4A3A", textAlign: "right", borderBottom: "1px solid #EDE5D5", paddingBottom: 4 }}>金額</div>

            {selTh === "LU" ? (<>
              {luSummary.nsCount > 0 && <><div style={{ color: "#C2563A" }}>班外非自轉 (60%)</div><div style={{ textAlign: "right" }}>{luSummary.nsCount}</div><div style={{ textAlign: "right" }}>NT$ {luSummary.nsPay.toLocaleString()}</div></>}
              {luSummary.selfCount > 0 && <><div style={{ color: "#B8860B" }}>班外自轉 (90%)</div><div style={{ textAlign: "right" }}>{luSummary.selfCount}</div><div style={{ textAlign: "right" }}>NT$ {luSummary.selfPay.toLocaleString()}</div></>}
            </>) : (<>
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("manual") && a.onDuty && !a.selfRef); return items.length > 0 ? <><div style={{ color: "#2E7D6F" }}>徒手·班內非自轉 (40%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"manual"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("manual") && !a.onDuty && !a.selfRef); return items.length > 0 ? <><div style={{ color: "#C2563A" }}>徒手·班外非自轉 (60%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"manual"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("manual") && a.onDuty && a.selfRef); return items.length > 0 ? <><div style={{ color: "#5B6ABF" }}>徒手·班內自轉 (70%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"manual"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("manual") && !a.onDuty && a.selfRef); return items.length > 0 ? <><div style={{ color: "#B8860B" }}>徒手·班外自轉 (90%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"manual"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("taping") && a.onDuty && !a.selfRef); return items.length > 0 ? <><div style={{ color: "#2E7D6F" }}>貼紮·班內非自轉 (40%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"taping"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("taping") && !a.onDuty && !a.selfRef); return items.length > 0 ? <><div style={{ color: "#C2563A" }}>貼紮·班外非自轉 (60%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"taping"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("taping") && a.onDuty && a.selfRef); return items.length > 0 ? <><div style={{ color: "#5B6ABF" }}>貼紮·班內自轉 (70%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"taping"),0).toLocaleString()}</div></> : null; })()}
            {(() => { const items = selDetail.filter(a => getApptTreats(a).includes("taping") && !a.onDuty && a.selfRef); return items.length > 0 ? <><div style={{ color: "#B8860B" }}>貼紮·班外自轉 (90%)</div><div style={{ textAlign: "right" }}>{items.length}</div><div style={{ textAlign: "right" }}>NT$ {items.reduce((s,a)=>s+calcPartialPay(a,"taping"),0).toLocaleString()}</div></> : null; })()}
            {selSummary.otherCount > 0 && <><div style={{ color: "#8B7355" }}>{isNewPrice(monthStart) ? "震波·震波雷射各半 125／雷射 100 (每份)" : "震波/雷射 (100/份)"}</div><div style={{ textAlign: "right" }}>{selSummary.otherCount} 份</div><div style={{ textAlign: "right" }}>NT$ {selSummary.otherPay.toLocaleString()}</div></>}
            {selTh !== "LU" && teamBonus[selTh] > 0 && (() => {
              const teamDetail = monthAppts.filter(a =>
                a.checkedIn && a.onDuty && getApptTreats(a).includes("manual") && a.therapist !== "X" && a.therapist !== selTh
              ).sort(sortByDateTime);
              return (<>
                <div style={{ color: "#2E7D6F", display: "flex", alignItems: "center", gap: 6 }}>
                  全團分潤（徒手5%）
                  <button onClick={e => { e.stopPropagation(); setShowTeamDetail(v => !v); }} style={{ fontSize: 10, padding: "1px 7px", borderRadius: 4, border: "1px solid #2E7D6F", background: showTeamDetail ? "#2E7D6F" : "#E8F5F0", color: showTeamDetail ? "white" : "#2E7D6F", cursor: "pointer", fontFamily: "'Noto Sans TC', sans-serif", fontWeight: 600 }}>{showTeamDetail ? "收起" : "明細"}</button>
                </div>
                <div />
                <div style={{ textAlign: "right", fontWeight: 700, color: "#2E7D6F" }}>+NT$ {salaryUnlocked ? teamBonus[selTh].toLocaleString() : "🔒"}</div>
                {showTeamDetail && <div style={{ gridColumn: "1/-1", background: "#E8F5F0", border: "1px solid #B8DDD4", borderRadius: 7, padding: "10px 12px", marginTop: 4 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#2E7D6F", marginBottom: 6 }}>全團分潤來源（{teamDetail.length} 筆）</div>
                  <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>
                    <thead><tr style={{ background: "#D0EDE6" }}>{["日期","時間","患者","治療師","時長","收費","分潤(5%)"].map(h => <th key={h} style={{ padding: "3px 6px", textAlign: "left", fontWeight: 600, color: "#1A5A4A", borderBottom: "1px solid #B8DDD4" }}>{h}</th>)}</tr></thead>
                    <tbody>{teamDetail.map((a, i) => {
                      const rev = calcRevenue(getApptManualDur(a), "manual", a.date);
                      const th2 = TH_MAP[a.therapist] || TH_MAP["X"];
                      return (<tr key={a.id} style={{ background: i % 2 === 0 ? "white" : "#F0FAF7" }}>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8" }}>{a.date}</td>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8" }}>{a.time}</td>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8", fontWeight: 600 }}>{a.patient}</td>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8" }}><span style={{ display: "inline-block", width: 14, height: 14, borderRadius: "50%", background: th2.color, color: "white", textAlign: "center", lineHeight: "14px", fontSize: 8, fontWeight: 700, marginRight: 3 }}>{thLabel(th2)}</span>{th2.name}</td>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8" }}>{getApptManualDur(a)}分</td>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8" }}>{salaryUnlocked ? rev : "🔒"}</td>
                        <td style={{ padding: "3px 6px", borderBottom: "1px solid #D8EDE8", fontWeight: 700, color: "#2E7D6F" }}>{salaryUnlocked ? `+${Math.round(rev * 0.05)}` : "🔒"}</td>
                      </tr>);
                    })}</tbody>
                  </table>
                </div>}
              </>);
            })()}
            <div style={{ gridColumn: "1/3", borderTop: "2px solid #3D2B1F", paddingTop: 8, marginTop: 4, fontWeight: 700, fontSize: 14, color: "#3D2B1F" }}>合計</div>
            <div style={{ borderTop: "2px solid #3D2B1F", paddingTop: 8, marginTop: 4, textAlign: "right", fontWeight: 700, fontSize: 14, color: "#C2563A" }}>NT$ {(selTh === "LU" ? luSummary.totalPay : selSummary.totalPay + (teamBonus[selTh] || 0)).toLocaleString()}</div>
          </>)}
          </div>)}
        </div>

        {/* Individual records */}
        <div style={{ padding: "14px 16px" }}>
          <div style={{ fontWeight: 700, color: "#3D2B1F", marginBottom: 10, fontSize: 13 }}>報到個案明細（{selDetail.length} 筆）</div>
          {selDetail.length === 0 ? <div style={{ color: "#B5A898", fontSize: 12, padding: 10 }}>本月無已報到個案</div> : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }}>
                <thead><tr style={{ background: "#F5F0E5" }}>
                  {(selTh === "LU"
                    ? (salaryUnlocked ? ["薪資", "日期", "時間", "患者", "時長", "轉介", "收費"] : ["日期", "時間", "患者", "時長", "轉介"])
                    : (salaryUnlocked ? ["薪資", "日期", "時間", "患者", "項目", "時長", "班別", "轉介", "收費"] : ["日期", "時間", "患者", "項目", "時長", "班別", "轉介"])
                  ).map(h => (
                    <th key={h} style={{ padding: "6px 8px", borderBottom: "1.5px solid #D4C5A9", textAlign: "left", fontWeight: 600, color: "#5A4A3A", whiteSpace: "nowrap" }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {selDetail.map((a, idx) => {
                    const isLu = selTh === "LU";
                    const ttLabel = isLu ? "徒手" : getApptTreatLabel(a);
                    const treats = getApptTreats(a);
                    let revenue = 0;
                    if (isLu) { revenue = calcRevenue(a.duration, "manual", a.date); }
                    else {
                      if (treats.includes("manual")) revenue += calcRevenue(getApptManualDur(a), "manual", a.date);
                      if (treats.includes("taping")) revenue += calcRevenue(15, "taping", a.date);
                    }
                    const showRevenue = isLu || treats.includes("manual") || treats.includes("taping");
                    const pay = isLu ? calcLuPay(a) : calcPay(a);
                    const prevDate = idx > 0 ? selDetail[idx - 1].date : null;
                    const dayBorder = prevDate && prevDate !== a.date ? "3px solid #C4A882" : "1px solid #EDE5D5";
                    return (
                      <tr key={a.id} style={{ borderTop: dayBorder }}>
                        {salaryUnlocked && <td style={{ padding: "5px 8px", textAlign: "right", fontWeight: 700, color: "#C2563A" }}>${pay}</td>}
                        <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>{a.date}</td>
                        <td style={{ padding: "5px 8px" }}>{a.time}</td>
                        <td style={{ padding: "5px 8px", fontWeight: 600 }}>{a.patient}</td>
                        {!isLu && <td style={{ padding: "5px 8px" }}><span style={{ padding: "1px 5px", borderRadius: 3, background: "#F5F0E5", fontSize: 10 }}>{ttLabel}</span></td>}
                        <td style={{ padding: "5px 8px" }}>{a.duration}分</td>
                        {!isLu && <td style={{ padding: "5px 8px" }}><span style={{ color: a.onDuty ? "#2E7D6F" : "#C2563A", fontWeight: 600 }}>{a.onDuty ? "班內" : "班外"}</span></td>}
                        <td style={{ padding: "5px 8px" }}><span style={{ color: a.selfRef ? "#5B6ABF" : "#B8860B", fontWeight: 600 }}>{a.selfRef ? "自轉" : "非自轉"}</span></td>
                        {salaryUnlocked && <td style={{ padding: "5px 8px", textAlign: "right" }}>{showRevenue ? `$${revenue}` : "-"}</td>}
                      </tr>
                    );
                  })}
                </tbody>
                {salaryUnlocked && <tfoot>
                  <tr style={{ background: "#F5F0E5", fontWeight: 700 }}>
                    <td colSpan={selTh === "LU" ? (salaryUnlocked ? 6 : 4) : (salaryUnlocked ? 8 : 6)} style={{ padding: "8px", textAlign: "right", color: "#3D2B1F" }}>治療小計</td>
                    <td style={{ padding: "8px", textAlign: "right", color: "#3D2B1F", fontSize: 13 }}>NT$ {(selTh === "LU" ? luSummary.totalPay : selSummary.totalPay).toLocaleString()}</td>
                  </tr>
                  {selTh !== "LU" && teamBonus[selTh] > 0 && <tr style={{ background: "#E8F5F0" }}>
                    <td colSpan={9} style={{ padding: "6px 8px", textAlign: "right", color: "#2E7D6F", fontSize: 11 }}>全團分潤（徒手5%）</td>
                    <td style={{ padding: "6px 8px", textAlign: "right", color: "#2E7D6F", fontWeight: 700, fontSize: 12 }}>+NT$ {teamBonus[selTh].toLocaleString()}</td>
                  </tr>}
                  <tr style={{ background: "#F0E8D8", fontWeight: 700 }}>
                    <td colSpan={selTh === "LU" ? 7 : 9} style={{ padding: "8px", textAlign: "right", color: "#3D2B1F", fontSize: 13 }}>應發合計</td>
                    <td style={{ padding: "8px", textAlign: "right", color: "#C2563A", fontSize: 14 }}>NT$ {(selTh === "LU" ? luSummary.totalPay : selSummary.totalPay + (teamBonus[selTh] || 0)).toLocaleString()}</td>
                  </tr>
                </tfoot>}
              </table>
            </div>
          )}
        </div>
      </div>
    )}
  </div>);
}

function ThFilterBar({ filterTh, setFilterTh, showNames, onLuClick }) {
  const isNone = filterTh === null;
  const noneStyle = {
    display: "flex", alignItems: "center", gap: 3,
    padding: showNames ? "4px 10px" : "0",
    width: showNames ? "auto" : 26, height: showNames ? 30 : 26,
    borderRadius: showNames ? 15 : "50%", cursor: "pointer",
    background: isNone ? "#3D2B1F" : "#3D2B1F20",
    color: isNone ? "white" : "#3D2B1F",
    border: isNone ? "2px solid #3D2B1F" : "2px solid transparent",
    outline: isNone ? "2px solid #3D2B1F" : "none",
    outlineOffset: isNone ? "2px" : "0",
    fontWeight: 700, fontSize: showNames ? 12 : 10,
    fontFamily: "'Noto Sans TC', sans-serif", transition: "all 0.15s",
  };
  return (<div style={{ display: "flex", gap: 4, alignItems: "center", padding: "5px 12px", background: "#FFFDF5", borderRadius: 7, border: "1px solid #E0D5C1", marginBottom: 8, fontSize: showNames ? 12 : 10, flexWrap: "wrap" }}>
    <span style={{ color: "#8B7355", marginRight: 4 }}>篩選：</span>
    {/* 不指定 tag */}
    <button onClick={() => setFilterTh(null)} style={noneStyle}>
      <span style={{ width: showNames ? "auto" : "100%", textAlign: "center" }}>{showNames ? "不指定" : "全"}</span>
    </button>
    {THERAPISTS.map(t => { const sel = filterTh === t.id; return (
      <button key={t.id} onClick={() => {
        if (onLuClick && t.id === "B" && !sel) { onLuClick(); return; }
        setFilterTh(sel ? null : t.id);
      }} style={{ display: "flex", alignItems: "center", gap: 3, padding: showNames ? "4px 10px" : "0", width: showNames ? "auto" : 26, height: showNames ? 30 : 26, borderRadius: showNames ? 15 : "50%", cursor: "pointer", background: sel ? t.color : `${t.color}20`, color: sel ? "white" : t.color, border: sel ? `2px solid ${t.color}` : "2px solid transparent", outline: sel ? `2px solid ${t.color}` : "none", outlineOffset: sel ? "2px" : "0", fontWeight: 700, fontSize: showNames ? 12 : 10, fontFamily: "'Noto Sans TC', sans-serif", transition: "all 0.15s" }}>
        <span style={{ width: showNames ? "auto" : "100%", textAlign: "center" }}>{thLabel(t)}</span>
        {showNames && <span style={{ fontWeight: 500, fontSize: showNames ? 11 : 9 }}>{t.name}</span>}
      </button>
    ); })}
  </div>);
}

// 生日：民國年月日。民國99年以前出生為六碼（YYMMDD，如 800515），民國100年以後出生為七碼（YYYMMDD，如 1000515）。
// 輸入七碼且開頭為 0（如病歷系統匯出的 0800515）時，自動去掉開頭的 0 轉成六碼，維持與既有資料一致。
function fmtBdayInput(v) { const d = String(v || "").replace(/\D/g, "").slice(0, 7); return d.length === 7 && d[0] === "0" ? d.slice(1) : d; }
function isValidBdayFront(b) { return /^\d{6}$/.test(b || "") || /^1\d{6}$/.test(b || ""); }

// 後台免重新輸入密碼的有效時間（同一台裝置、從輸入密碼成功起算）。要改時限只要改這個數字。
const ADMIN_SESSION_HOURS = 24;
const ADMIN_LOGIN_STAMP_KEY = "adminLoginAt";
function markAdminLoginStamp() { try { localStorage.setItem(ADMIN_LOGIN_STAMP_KEY, String(Date.now())); } catch (e) { /* 無痕或封鎖儲存時就每次都要輸入密碼 */ } }
function clearAdminLoginStamp() { try { localStorage.removeItem(ADMIN_LOGIN_STAMP_KEY); } catch (e) { /* ignore */ } }
function adminLoginIsRecent() {
  try {
    const t = Number(localStorage.getItem(ADMIN_LOGIN_STAMP_KEY));
    return Number.isFinite(t) && t > 0 && Date.now() - t >= 0 && Date.now() - t < ADMIN_SESSION_HOURS * 3600 * 1000;
  } catch (e) { return false; }
}

function PwGate({ onAuth }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const go = async () => {
    if (!pw.trim()) return;
    setLoading(true); setErr("");
    try {
      const cred = await signInWithEmailAndPassword(auth, ADMIN_EMAIL, pw);
      // 強制刷新 ID token，確保 Firestore 規則會用到的憑證已經真正就緒，
      // 避免登入後立刻訂閱 onSnapshot 時因為憑證還沒同步好而被規則擋下（permission-denied）
      await cred.user.getIdToken(true);
      markAdminLoginStamp();
      onAuth();
    } catch (e) {
      if (e.code === "auth/invalid-credential" || e.code === "auth/wrong-password") setErr("密碼錯誤");
      else if (e.code === "auth/too-many-requests") setErr("嘗試次數過多，請稍後再試");
      else if (e.code === "auth/network-request-failed") setErr("網路連線失敗");
      else setErr("登入失敗：" + e.code);
      setPw("");
    } finally {
      setLoading(false);
    }
  };

  return (<div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: "55vh", gap: 14 }}>
    <div style={{ fontSize: 36 }}>🔒</div>
    <h2 style={{ margin: 0, fontFamily: "'Noto Serif TC', serif", color: "#3D2B1F", fontSize: 18 }}>後台管理登入</h2>
    <div style={{ display: "flex", gap: 6 }}>
      <input type="password" value={pw} onChange={e => { setPw(e.target.value); setErr(""); }} onKeyDown={e => e.key === "Enter" && !loading && go()} placeholder="請輸入密碼" disabled={loading} style={{ padding: "9px 12px", borderRadius: 7, border: `1.5px solid ${err ? "#C2563A" : "#D4C5A9"}`, fontSize: 13, background: loading ? "#F0EBE0" : "#FFFDF5", fontFamily: "'Noto Sans TC', sans-serif", outline: "none", width: 180 }} />
      <button onClick={go} disabled={loading} style={{ padding: "9px 16px", borderRadius: 7, border: "none", cursor: loading ? "wait" : "pointer", background: loading ? "#8B7355" : "linear-gradient(135deg, #3D2B1F, #5A3A2A)", color: "#F5EDDC", fontWeight: 600, fontSize: 13, fontFamily: "'Noto Sans TC', sans-serif" }}>{loading ? "驗證中…" : "進入"}</button>
    </div>
    {err && <span style={{ color: "#C2563A", fontSize: 11 }}>{err}</span>}
  </div>);
}

/* ═══════════════════════════════════════════ MAIN ═══════════════════════════════════════════ */
export default function App() {
  const [appts, setAppts] = useState([]);
  const [luAppts, setLuAppts] = useState([]);
  const [cs, setCs] = useState({});
  const [luSlotCfg, setLuSlotCfg] = useState({});
  const [mainSlotCfg, setMainSlotCfg] = useState({});
  const [patientDB, setPatientDB] = useState([]); // [{chartNum, name, birthday, idNum}]
  const [page, setPage] = useState("front"); // front | admin-gate | admin
  // 隨時反映最新的 page，給非同步回呼判斷「回來的時候是不是已經進了後台」用
  const pageRef = useRef(page);
  pageRef.current = page;
  const [authReady, setAuthReady] = useState(false);

  // Restore admin session on reload
  // 同一台裝置在 ADMIN_SESSION_HOURS 小時內輸入過密碼：重新整理後直接回到後台、不必再輸入密碼；
  // 超過時限（或沒有登入紀錄）：自動登出，回到前台，要再輸入密碼。
  // 只在「頁面剛載入的第一次回報」做這個判斷，避免誤傷剛輸入完密碼的登入流程。
  useEffect(() => {
    let isInitial = true;
    const unsub = onAuthStateChanged(auth, (user) => {
      const initial = isInitial; isInitial = false;
      if (user && user.email === ADMIN_EMAIL) {
        if (initial && !adminLoginIsRecent()) {
          signOut(auth).catch(e => console.error(e)).finally(() => setAuthReady(true));
          return;
        }
        user.getIdToken(true).finally(() => {
          if (initial) setPage("admin");
          else setPage(p => p === "front" ? "front" : "admin");
          setAuthReady(true);
        });
        return;
      }
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  const handleLogout = async () => {
    try { await signOut(auth); } catch (e) { console.error(e); }
    clearAdminLoginStamp();
    setPage("front");
  };

  // Excel code → booking therapist ID
  const EXCEL_TO_TH = { A: "A", B: "B", C: "C", D: "D", V: "E" };
  const PERIOD_LABELS = { "0800-1200": "m", "1400-1800": "a", "1800-2130": "e" };

  const loadShiftExcel = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = e => {
      try {
        const wb = XLSX.read(e.target.result, { type: "array", cellDates: true });
        const ws = wb.Sheets["PT"];
        if (!ws) { setAlertMsg("❌ 找不到 PT 頁籤"); return; }
        const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });

        // Build shift map: { "A-2026-07-01": ["m","a"] }
        const newShifts = {};
        let i = 0;
        while (i < data.length) {
          const row = data[i];
          // Date row: contains Date objects
          const dateCols = [];
          row.forEach((v, ci) => {
            if (v instanceof Date || (typeof v === "number" && XLSX.SSF.is_date)) {
              // Try to get a proper date
              const d = v instanceof Date ? v : new Date(Math.round((v - 25569) * 86400 * 1000));
              if (!isNaN(d.getTime()) && d.getFullYear() > 2000) {
                dateCols.push({ col: ci, ds: fd(d) });
              }
            }
          });
          if (dateCols.length > 0) {
            // Next 3 rows are morning / afternoon / evening
            const periodRows = [data[i + 1], data[i + 2], data[i + 3]].filter(Boolean);
            periodRows.forEach(pRow => {
              const periodKey = pRow[0];
              const period = PERIOD_LABELS[periodKey];
              if (!period) return;
              dateCols.forEach(({ col, ds }) => {
                // Scan 6 columns from the date's column
                for (let c = col; c < col + 6; c++) {
                  const code = pRow[c];
                  const thId = EXCEL_TO_TH[code];
                  if (!thId) continue;
                  const key = `${thId}-${ds}`;
                  if (!newShifts[key]) newShifts[key] = [];
                  if (!newShifts[key].includes(period)) newShifts[key].push(period);
                }
              });
            });
            i += 4; // skip date row + 3 period rows
          } else {
            i++;
          }
        }

        // Sort periods in order m/a/e
        const ORDER = ["m", "a", "e"];
        Object.keys(newShifts).forEach(k => {
          newShifts[k].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
        });

        const count = Object.keys(newShifts).length;
        if (count === 0) { setAlertMsg("❌ 未找到任何有效班次，請確認 PT 頁籤格式"); return; }

        // Merge into existing cs and save to Firestore
        const merged = { ...cs, ...newShifts };
        setDoc(doc(db, "config", "shifts"), merged)
          .then(() => setAlertMsg(`✅ 班表匯入成功！共設定 ${count} 筆班次`))
          .catch(err => setAlertMsg("❌ 儲存失敗：" + err.message));
      } catch (err) {
        setAlertMsg("❌ 解析失敗：" + err.message);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const loadPatientCSV = (file) => {    if (!file) return;
    const reader = new FileReader();
    reader.onload = e => {
      try {
        const text = e.target.result.replace(/^\uFEFF/, ""); // strip BOM
        const rows = text.split(/\r?\n/).filter(l => l.trim());
        // Expect header: 病歷號,姓名,生日,身分證
        const db = rows.slice(1).map(row => {
          const cols = row.split(",").map(c => c.replace(/^"|"$/g, "").trim());
          const rawChart = cols[0] || "";
          const bday7 = (cols[2] || "").replace(/\D/g, "");
          return {
            chartNum: String(parseInt(rawChart) || 0), // remove leading zeros
            name: cols[1] || "",
            birthday: bday7.length === 7 && bday7[0] === "0" ? bday7.slice(1) : bday7, // 開頭補0的七碼→六碼；民國100年後的七碼（開頭為1）保留
            idNum: (cols[3] || "").toUpperCase(),
          };
        }).filter(r => r.chartNum && r.name);
        setPatientDB(db);
        setAlertMsg(`✅ 病患資料庫已載入：${db.length} 筆`);
      } catch (err) {
        setAlertMsg("❌ CSV 解析失敗：" + err.message);
      }
    };
    reader.readAsText(file, "utf-8");
  };

  // ── Firestore listeners ──
  const [fireErr, setFireErr] = useState("");
  // Load range: from 60 days ago to 2 months ahead (covers history needed for salary + future bookings)
  const getDefaultRange = () => {
    const from = new Date(); from.setDate(from.getDate() - 60);
    const to = new Date(); to.setMonth(to.getMonth() + 2); to.setDate(to.getDate() + 1);
    return { from: fd(from), to: fd(to) };
  };
  const [loadRange, setLoadRange] = useState(getDefaultRange);

  const ensureRangeCovers = useCallback((dateStr) => {
    setLoadRange(prev => {
      if (dateStr >= prev.from && dateStr <= prev.to) return prev;
      const from = dateStr < prev.from ? dateStr : prev.from;
      const to = dateStr > prev.to ? dateStr : prev.to;
      return { from, to };
    });
  }, []);

  const refreshFrontSlots = useCallback(async (range) => {
    const r = range || loadRange;
    try {
      const res = await callFn("getSlotStatus", { from: r.from, to: r.to });
      // 若這個（可能很慢的）前台請求回來時，使用者已經進了後台，就丟棄這份「匿名化」資料，
      // 否則會把後台 onSnapshot 剛載入的完整資料（含姓名）蓋掉，而且不會再自動恢復
      if (pageRef.current === "admin") return;
      setAppts((res.appts || []).map((s, i) => ({ ...s, id: `a_${s.date}_${s.time}_${i}` })));
      setLuAppts((res.luAppts || []).map((s, i) => ({ ...s, id: `l_${s.date}_${s.time}_${i}` })));
    } catch (e) {
      console.error("refreshFrontSlots error:", e);
      if (pageRef.current !== "admin") setFireErr("Firestore 連線錯誤：" + e.message);
    }
  }, [loadRange]);

  useEffect(() => {
    if (page === "admin") {
      // 管理員：直接讀取完整資料（Firestore 規則已限制僅限已登入管理員）
      // 登入／頁面重新整理後，Auth 憑證有機率還沒完全同步到 Firestore，
      // 導致第一次訂閱被規則擋下（permission-denied）。這裡加上短延遲自動重試，
      // 避免畫面卡在舊的（前台匿名化）資料上，看起來像是「患者姓名不見了」。
      let cancelled = false;
      let unsub1 = () => {}, unsub2 = () => {};
      let retries = 0;
      const MAX_RETRIES = 4;

      const subscribe = () => {
        const handleErr = (e) => {
          console.error("Firestore listener error:", e);
          if (e.code === "permission-denied" && retries < MAX_RETRIES && !cancelled) {
            retries++;
            setTimeout(() => { if (!cancelled) subscribe(); }, 1000 * retries);
          } else {
            setFireErr("Firestore 連線錯誤：" + e.message);
          }
        };
        const q1 = query(collection(db, "appts"), where("date", ">=", loadRange.from), where("date", "<=", loadRange.to));
        unsub1 = onSnapshot(q1, snap => {
          retries = 0; setFireErr("");
          setAppts(snap.docs.map(d => ({ ...d.data(), id: d.id })));
        }, handleErr);
        const q2 = query(collection(db, "luAppts"), where("date", ">=", loadRange.from), where("date", "<=", loadRange.to));
        unsub2 = onSnapshot(q2, snap => {
          setLuAppts(snap.docs.map(d => ({ ...d.data(), id: d.id })));
        }, handleErr);
      };
      subscribe();
      return () => { cancelled = true; unsub1(); unsub2(); };
    } else {
      // 前台：改用 Cloud Function 取得「匿名化」時段狀態（不含姓名/生日/病歷號），
      // 避免前台直接讀取 Firestore 造成病患個資外洩
      const onErr = (e) => { console.error("Firestore listener error:", e); setFireErr("Firestore 連線錯誤：" + e.message); };
      refreshFrontSlots(loadRange);
      // 每 20 秒刷新，同時讓 API 保持溫熱。頁面在背景（切到別的分頁、手機鎖屏、視窗最小化）時暫停，
      // 避免沒人在看的分頁一直讀取 Firestore 產生費用；切回前景時立刻刷新一次。
      const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";
      const interval = setInterval(() => { if (isVisible()) refreshFrontSlots(loadRange); }, 20000);
      const onVisible = () => { if (isVisible()) refreshFrontSlots(loadRange); };
      document.addEventListener("visibilitychange", onVisible);
      return () => { clearInterval(interval); document.removeEventListener("visibilitychange", onVisible); };
    }
  }, [loadRange, page]);

  useEffect(() => {
    const onErr = (e) => { console.error("Firestore listener error:", e); setFireErr("Firestore 連線錯誤：" + e.message); };
    const unsub3 = onSnapshot(doc(db, "config", "shifts"), snap => {
      setCs(snap.exists() ? snap.data() : {});
    }, onErr);
    const unsub4 = onSnapshot(doc(db, "config", "luSlotCfg"), snap => {
      setLuSlotCfg(snap.exists() ? snap.data() : {});
    }, onErr);
    const unsub5 = onSnapshot(doc(db, "config", "mainSlotCfg"), snap => {
      setMainSlotCfg(snap.exists() ? snap.data() : {});
    }, onErr);
    return () => { unsub3(); unsub4(); unsub5(); };
  }, []);
  const [selDate, setSelDateRaw] = useState(() => { const now = new Date(); const dow = now.getDay(); if (dow === 6) { now.setDate(now.getDate() + 2); } else if (dow === 0) { now.setDate(now.getDate() + 1); } return now; });
  const selDateRef = useRef(selDate);
  useEffect(() => { selDateRef.current = selDate; }, [selDate]);
  const setSelDate = useCallback((d) => {
    const next = typeof d === "function" ? d(selDateRef.current) : d;
    setSelDateRaw(next);
    ensureRangeCovers(fd(next));
  }, [ensureRangeCovers]);
  const [frontTab, setFrontTab] = useState("book"); // book | lu | lookup
  const [adminTab, setAdminTab] = useState("schedule"); // schedule | lu | salary | shifts
  const [adminView, setAdminView] = useState("day");
  const [luAdminView, setLuAdminView] = useState("day");
  const [filterTh, setFilterTh] = useState(null); // therapist id to highlight
  const [bookingModal, setBookingModal] = useState(null);
  const [luBookingModal, setLuBookingModal] = useState(null);
  const [adminDetailModal, setAdminDetailModal] = useState(null);
  const [luDetailModal, setLuDetailModal] = useState(null);
  const [alertMsg, setAlertMsg] = useState("");
  const [luChoiceModal, setLuChoiceModal] = useState(false);

  // ── Undo history (up to 5 steps) ──
  const [undoStack, setUndoStack] = useState([]); // [{type, payload}]
  const pushUndo = (entry) => setUndoStack(prev => [entry, ...prev].slice(0, 5));
  const canUndo = undoStack.length > 0;
  const [copyMode, setCopyMode] = useState(null); // { appt, copyTh } or null
  const [copyAskModal, setCopyAskModal] = useState(null); // { appt, isLu } pending ask

  // ── Main appts handlers ──
  const handleBook = async (appt) => {
    if (page !== "admin") {
      // 前台：透過 Cloud Function 送出（伺服器端驗證，不直接寫 Firestore）
      try {
        const { id, ...data } = appt;
        const r = await callFn("createBooking", { collection: "appts", ...data });
        if (!r.success) { setAlertMsg("❌ " + (r.error || "預約失敗")); throw new Error(r.error || "預約失敗"); }
        await refreshFrontSlots();
      } catch (e) {
        console.error("handleBook (front) error:", e);
        if (!e.message?.startsWith?.("❌")) setAlertMsg("預約失敗：" + e.message);
        throw e;
      }
      return;
    }
    try {
      const { id, ...data } = appt;
      const ref = await addDoc(collection(db, "appts"), data);
      pushUndo({ type: "addAppt", id: ref.id, collection: "appts" });
    } catch (e) {
      console.error("handleBook error:", e);
      setAlertMsg("預約寫入失敗：" + e.message);
    }
  };
  const handleDelete = async (id) => {
    try {
      const snap = appts.find(a => a.id === id);
      if (snap) { const { id: _id, ...data } = snap; pushUndo({ type: "deleteAppt", id, data, collection: "appts" }); }
      await deleteDoc(doc(db, "appts", id));
      setAdminDetailModal(null);
    } catch (e) { console.error("delete error:", e); setAlertMsg("刪除失敗：" + e.message); }
  };
  const handleUpdate = async (id, ch) => {
    try {
      const prev = appts.find(a => a.id === id);
      if (prev) { const rollback = {}; Object.keys(ch).forEach(k => { rollback[k] = prev[k]; }); pushUndo({ type: "updateAppt", id, rollback, collection: "appts" }); }
      await updateDoc(doc(db, "appts", id), ch);
      setAdminDetailModal(prev2 => prev2?.id === id ? { ...prev2, ...ch } : prev2);
    } catch (e) { console.error("update error:", e); setAlertMsg("更新失敗：" + e.message); }
  };
  // Helper: validate and execute paste
  const executePaste = useCallback((d, t, targetCollection) => {
    if (!copyMode) return;
    const { appt, copyTh, isLu } = copyMode;
    const { id: _id, date: _date, time: _time, checkedIn: _ci, ...base } = appt;
    const ds2 = fd(d);
    const dur2 = appt.duration;
    const pasteData = copyTh && !isLu
      ? { ...base, date: ds2, time: t, checkedIn: false, onDuty: base.therapist && base.therapist !== "X" ? getPeriodStateAt(base.therapist, d, t, cs) === "on" : true }
      : copyTh && isLu && targetCollection === "appts"
        // Lu → main with copyTh: use 盧(B), onDuty from target slot
        ? { patient: appt.patient, birthday: appt.birthday || "", idNum: appt.idNum || "", chartNum: appt.chartNum || "", selfRef: appt.selfRef || false, date: ds2, time: t, duration: appt.duration, checkedIn: false, therapist: "B", onDuty: getPeriodStateAt("B", d, t, cs) === "on", treats: ["manual"], manualDur: appt.duration, swDoses: 0, laserDoses: 0 }
      : { patient: appt.patient, birthday: appt.birthday || "", idNum: appt.idNum || "", chartNum: appt.chartNum || "", selfRef: appt.selfRef || false, date: ds2, time: t, duration: appt.duration, checkedIn: false,
          ...(targetCollection === "appts" ? { therapist: "X", onDuty: true, treats: appt.treats || ["manual"], manualDur: appt.manualDur || appt.duration, swDoses: appt.swDoses || 0, laserDoses: appt.laserDoses || 0 } : {}) };

    const doBook = () => {
      if (targetCollection === "luAppts") { handleLuBook(pasteData); }
      else { handleBook(pasteData); }
      setCopyMode(null);
      setAlertMsg(`✅ 已複製「${appt.patient}」到 ${fd(d)} ${t}`);
    };

    const warnings = [];

    // 治療師排班檢查（原本就有）
    if (copyTh) {
      const thId = base.therapist;
      if (thId && thId !== "X" && targetCollection === "appts" && getPeriodStateAt(thId, d, t, cs) === null) {
        warnings.push(`${TH_MAP[thId]?.name || thId} 在 ${ds2} ${t} 無排班`);
      }
      // Lu copy to main: check 盧(B) shift, but skip onDuty mismatch (Lu = always 班外, but paste can go to either)
      if (isLu && targetCollection === "appts" && getPeriodStateAt("B", d, t, cs) === null) {
        warnings.push(`盧治療師 在 ${ds2} ${t} 無排班`);
      }
    }

    // 目標時段佔用／緩衝檢查（新增：複製貼上之前完全沒檢查，會悄悄覆蓋掉已有的預約）
    if (targetCollection === "appts") {
      const thId = pasteData.therapist;
      if (thId && thId !== "X") {
        if (slotConflict(appts, ds2, t, dur2, null, a => a.therapist === thId)) warnings.push(`${TH_MAP[thId]?.name || thId} 在此時段已有其他患者`);
        if (bufferConflict(appts, ds2, t, dur2, thId, null)) warnings.push("與該治療師其他預約間隔不足（違反緩衝規定）");
      }
      if (pasteData.onDuty && onDutySlotConflict(appts, ds2, t, dur2, null)) warnings.push("此時段班內已有其他治療師看診中");
    } else {
      if (luSlotOccupied(luAppts, ds2, t, dur2, null)) warnings.push("此時段已有其他患者");
      if (luBufferConflict(luAppts, ds2, t, dur2, null)) warnings.push("與前後預約間隔不足（違反緩衝規定）");
    }

    if (warnings.length > 0) {
      if (!window.confirm(`⚠️ ${warnings.join("；")}。確定仍要貼上嗎？`)) return;
    }
    doBook();
  }, [copyMode, cs, appts, luAppts]);

  const handleUndo = async () => {
    if (!undoStack.length) return;
    const [entry, ...rest] = undoStack;
    setUndoStack(rest);
    try {
      if (entry.type === "addAppt") {
        await deleteDoc(doc(db, entry.collection, entry.id));
      } else if (entry.type === "deleteAppt") {
        await addDoc(collection(db, entry.collection), entry.data);
      } else if (entry.type === "updateAppt") {
        await updateDoc(doc(db, entry.collection, entry.id), entry.rollback);
      }
      setAlertMsg("✅ 已復原上一步");
    } catch (e) { setAlertMsg("復原失敗：" + e.message); }
  };
  const handleCopyDates = async (appt, targets) => {
    const batch = writeBatch(db);
    let sk = 0;
    const { id, ...base } = appt;
    targets.forEach(ds => {
      if (base.onDuty && onDutySlotConflict(appts, ds, base.time, base.duration, null)) { sk++; return; }
      const ref = doc(collection(db, "appts"));
      batch.set(ref, { ...base, date: ds, checkedIn: false });
    });
    await batch.commit();
    const added = targets.length - sk;
    setAlertMsg(`已複製 ${added} 筆${sk ? `（${sk} 筆跳過）` : ""}`);
  };

  // ── Lu appts handlers ──
  const handleLuBook = async (appt) => {
    if (page !== "admin") {
      try {
        const { id, ...data } = appt;
        const r = await callFn("createBooking", { collection: "luAppts", ...data });
        if (!r.success) { setAlertMsg("❌ " + (r.error || "預約失敗")); throw new Error(r.error || "預約失敗"); }
        await refreshFrontSlots(); // 立即刷新日曆，不用等 20 秒輪詢
      } catch (e) {
        console.error("handleLuBook (front) error:", e);
        if (!e.message?.startsWith?.("❌")) setAlertMsg("預約失敗：" + e.message);
        throw e;
      }
      return;
    }
    try {
      const { id, ...data } = appt;
      const ref = await addDoc(collection(db, "luAppts"), data);
      pushUndo({ type: "addAppt", id: ref.id, collection: "luAppts" });
    } catch (e) {
      console.error("handleLuBook error:", e);
      setAlertMsg("預約寫入失敗：" + e.message);
    }
  };
  const handleLuDelete = async (id) => {
    try {
      const snap = luAppts.find(a => a.id === id);
      if (snap) { const { id: _id, ...data } = snap; pushUndo({ type: "deleteAppt", id, data, collection: "luAppts" }); }
      await deleteDoc(doc(db, "luAppts", id));
      setLuDetailModal(null);
    } catch (e) { console.error("lu delete error:", e); setAlertMsg("刪除失敗：" + e.message); }
  };
  const handleLuUpdate = async (id, ch) => {
    try {
      const prev = luAppts.find(a => a.id === id);
      if (prev) { const rollback = {}; Object.keys(ch).forEach(k => { rollback[k] = prev[k]; }); pushUndo({ type: "updateAppt", id, rollback, collection: "luAppts" }); }
      await updateDoc(doc(db, "luAppts", id), ch);
      setLuDetailModal(prev2 => prev2?.id === id ? { ...prev2, ...ch } : prev2);
    } catch (e) { console.error("lu update error:", e); setAlertMsg("更新失敗：" + e.message); }
  };
  const handleLuCopyDates = async (appt, targets) => {
    const batch = writeBatch(db);
    let sk = 0;
    const { id, ...base } = appt;
    targets.forEach(ds => {
      if (luSlotOccupied(luAppts, ds, base.time, base.duration, null)) { sk++; return; }
      const ref = doc(collection(db, "luAppts"));
      batch.set(ref, { ...base, date: ds, checkedIn: false });
    });
    await batch.commit();
    const added = targets.length - sk;
    setAlertMsg(`已複製 ${added} 筆${sk ? `（${sk} 筆跳過）` : ""}`);
  };

  // ── Config writers (wrap setters to sync to Firestore) ──
  const fireSetMainSlotCfg = (updater) => {
    const next = typeof updater === "function" ? updater(mainSlotCfg) : updater;
    const clean = {}; Object.entries(next).forEach(([k, v]) => { if (v !== undefined) clean[k] = v; });
    setDoc(doc(db, "config", "mainSlotCfg"), clean).catch(e => { console.error("mainSlotCfg write error:", e); setAlertMsg("寫入失敗：" + e.message); });
  };
  const fireSetLuSlotCfg = (updater) => {
    const next = typeof updater === "function" ? updater(luSlotCfg) : updater;
    const clean = {}; Object.entries(next).forEach(([k, v]) => { if (v !== undefined) clean[k] = v; });
    setDoc(doc(db, "config", "luSlotCfg"), clean).catch(e => { console.error("luSlotCfg write error:", e); setAlertMsg("寫入失敗：" + e.message); });
  };
  const fireSetCs = (updater) => {
    const next = typeof updater === "function" ? updater(cs) : updater;
    setDoc(doc(db, "config", "shifts"), next).catch(e => { console.error("shifts write error:", e); setAlertMsg("寫入失敗：" + e.message); });
  };

  const isAdmin = page === "admin";

  return (<div style={{ minHeight: "100vh", background: "#F8F2E6", fontFamily: "'Noto Sans TC', sans-serif" }}>
    <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@300;400;500;600;700&family=Noto+Serif+TC:wght@400;700&display=swap" rel="stylesheet" />
    <header style={{ background: "linear-gradient(135deg, #3D2B1F, #5A3A2A)", padding: "10px 18px", boxShadow: "0 4px 20px rgba(0,0,0,0.15)" }}>
      <div style={{ maxWidth: 1100, margin: "0 auto", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}><div style={{ width: 32, height: 32, borderRadius: 7, background: "#C2563A", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16 }}>🤲</div><h1 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#F5EDDC", fontFamily: "'Noto Serif TC', serif", letterSpacing: 1 }}>家歡診所徒手震波預約系統{isAdmin && " — 後台"}</h1></div>
        <div style={{ display: "flex", gap: 3, alignItems: "center", flexWrap: "wrap" }}>
          {isAdmin ? (<>
            {[{ k: "schedule", l: "排程表" }, { k: "lu", l: "盧獨立時段" }, { k: "lookup", l: "🔍 查詢" }, { k: "salary", l: "薪資" }, { k: "shifts", l: "班表" }].map(t => (<button key={t.k} onClick={() => setAdminTab(t.k)} style={{ padding: "5px 10px", borderRadius: 5, border: "none", cursor: "pointer", background: adminTab === t.k ? (t.k === "lu" ? LU_COLOR : "#C2563A") : "rgba(255,255,255,0.1)", color: adminTab === t.k ? "white" : "#C4B49A", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>{t.l}</button>))}
            <div style={{ width: 1, height: 18, background: "#5A4A3A", margin: "0 4px" }} />
            {canUndo && <button onClick={handleUndo} style={{ padding: "5px 10px", borderRadius: 5, border: "1px solid #C4B49A55", background: "rgba(255,255,255,0.08)", color: "#F0C080", cursor: "pointer", fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif" }} title={`可復原 ${undoStack.length} 步`}>↩ 上一步</button>}
            <label title="上傳 Excel 班表（PT 頁籤）" style={{ padding: "5px 10px", borderRadius: 5, border: "1px solid #C4B49A55", background: "rgba(255,255,255,0.06)", color: "#C4B49A", cursor: "pointer", fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif", whiteSpace: "nowrap" }}>
              📅 上傳班表
              <input type="file" accept=".xlsx,.xls" style={{ display: "none" }} onChange={e => { loadShiftExcel(e.target.files[0]); e.target.value = ""; }} />
            </label>
            <label title={patientDB.length ? `已載入 ${patientDB.length} 筆` : "尚未載入"} style={{ padding: "5px 10px", borderRadius: 5, border: `1px solid ${patientDB.length ? "#6FC" : "#C4B49A55"}`, background: patientDB.length ? "rgba(100,255,150,0.12)" : "rgba(255,255,255,0.06)", color: patientDB.length ? "#6FC" : "#C4B49A", cursor: "pointer", fontSize: 11, fontFamily: "'Noto Sans TC', sans-serif", whiteSpace: "nowrap" }}>
              📂 {patientDB.length ? "病患庫已上傳" : "載入病患庫"}
              <input type="file" accept=".csv,.txt" style={{ display: "none" }} onChange={e => { loadPatientCSV(e.target.files[0]); e.target.value = ""; }} />
            </label>
            <button onClick={handleLogout} style={{ padding: "5px 10px", borderRadius: 5, border: "1px solid #C4B49A55", background: "transparent", color: "#C4B49A", cursor: "pointer", fontSize: 13 }}>🚪 登出</button>
          </>) : (<>
            {[{ k: "book", l: "📅 預約" }, { k: "lookup", l: "🔍 查詢及取消" }].map(t => (<button key={t.k} onClick={() => { setPage("front"); setFrontTab(t.k); }} style={{ padding: "6px 12px", borderRadius: 5, border: "none", cursor: "pointer", background: frontTab === t.k && page === "front" ? "#C2563A" : "rgba(255,255,255,0.1)", color: frontTab === t.k && page === "front" ? "white" : "#C4B49A", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>{t.l}</button>))}
            <div style={{ width: 1, height: 18, background: "#5A4A3A", margin: "0 4px" }} /><button onClick={() => setPage("admin-gate")} style={{ padding: "5px 10px", borderRadius: 5, border: "1px solid #C4B49A55", background: "transparent", color: "#C4B49A", cursor: "pointer", fontSize: 10 }}>🔐 後台</button>
          </>)}
        </div>
      </div>
    </header>

    <main style={{ maxWidth: 1100, margin: "0 auto", padding: "14px 10px" }}>
      {fireErr && <div style={{ background: "#FEE2E2", border: "1.5px solid #EF4444", borderRadius: 8, padding: "10px 14px", marginBottom: 12, color: "#991B1B", fontSize: 13, fontWeight: 600 }}>⚠️ {fireErr}</div>}
      {/* ── FRONT ── */}
      {page === "front" && frontTab === "book" && (<>
        <div style={{ background: "#FFFDF5", border: "1.5px solid #E0D5C1", borderRadius: 10, padding: "14px 16px", marginBottom: 12, fontSize: 17, color: "#5A4A3A", lineHeight: 1.8 }}>
          <div style={{ fontWeight: 700, color: "#3D2B1F", fontSize: 19, marginBottom: 8, fontFamily: "'Noto Serif TC', serif" }}>📋 預約說明</div>
          <div style={{ paddingLeft: 4 }}>
            <div style={{ marginBottom: 8, color: "#C2563A", fontWeight: 700 }}>{isNewPrice(fd(new Date())) ? "*反應行情及成本，自115/11/1起已調整徒手價格至350元/15分，震波價格至2000元，謝謝您的支持與諒解*" : "*反應行情及成本，預計於115/11/1調整徒手價格至350元/15分，調整震波價格至2000元，謝謝您的支持與諒解*"}</div>
            <div style={{ marginBottom: 4 }}><span style={{ color: "#C2563A", fontWeight: 700 }}>1.</span> 初診的朋友請先完成門診評估後，再進行治療預約喔！若尚未看診就預約，報到時可能會取消該預約，敬請見諒。</div>
            <div style={{ marginBottom: 4 }}><span style={{ color: "#C2563A", fontWeight: 700 }}>2.</span> 預約時可以直接選擇時段，也可以點選治療師查看可預約時間；點選「不指定」即可回到全部時段。完成預約後，記得至「查詢及取消」頁面，輸入身分證字號確認是否預約成功。</div>
            <div style={{ marginBottom: 4 }}><span style={{ color: "#C2563A", fontWeight: 700 }}>3.</span> 當日暫不開放線上預約與取消，請來電洽詢。另，僅限「線上預約」之紀錄可於系統查詢與取消；若是由櫃台預約，則需再請櫃台處理。次月預約功能將於每月25日自動開放，歡迎多加利用。</div>
            <div style={{ marginBottom: 4 }}><span style={{ color: "#C2563A", fontWeight: 700 }}>4.</span> 請於預約時間前準時報到。因後續可能有其他患者安排，如遲到將依現場狀況調整，可能縮短治療時間或改期，恕不提供折時或折價。</div>
            <div style={{ marginBottom: 4 }}><span style={{ color: "#C2563A", fontWeight: 700 }}>5.</span> 如果臨時無法前來，請記得於一天前完成線上取消。若多次未到且未取消，為了維護其他患者的權益，系統可能會暫停您的預約功能，謝謝您的配合與體諒。</div>
            <div><span style={{ color: "#C2563A", fontWeight: 700 }}>6.</span> 特殊需求可填備註（例：指定男／女老師），我們會視報到時現場狀況儘量安排。</div>
          </div>
        </div>
        <NavCtrl selDate={selDate} setSelDate={setSelDate} viewMode="week" setViewMode={() => {}} showDayView={false} /><div style={{ display: "flex", gap: 10, marginBottom: 10, padding: "7px 12px", background: "#FFFDF5", borderRadius: 7, border: "1px solid #E0D5C1", fontSize: 14, flexWrap: "wrap" }}>{window.innerWidth >= 600 && <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ display: "inline-block", width: 16, height: 12, borderRadius: 2, background: "#2A2A2A" }} /><span>未開放或已占用</span></span>}{window.innerWidth >= 600 && <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ display: "inline-block", width: 16, height: 12, borderRadius: 2, background: "#FFFDF5", border: "1px solid #D4C5A9" }} /><span>可預約（點擊）</span></span>}{filterTh && <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ display: "inline-block", width: 16, height: 12, borderRadius: 2, background: "#8E8E8E" }} /><span>無班或須緩衝</span></span>}</div><ThFilterBar filterTh={filterTh} setFilterTh={setFilterTh} showNames onLuClick={() => setLuChoiceModal(true)} /><FrontWeekGrid appts={appts} selDate={selDate} onCellClick={(d, t) => setBookingModal({ date: d, time: t })} mainSlotCfg={mainSlotCfg} filterTh={filterTh} cs={cs} /></>)}

      {page === "front" && frontTab === "lu" && (<><NavCtrl selDate={selDate} setSelDate={setSelDate} viewMode="week" setViewMode={() => {}} showDayView={false} /><div style={{ display: "flex", gap: 10, marginBottom: 10, padding: "7px 12px", background: "#F8FDFB", borderRadius: 7, border: `1px solid ${LU_COLOR}30`, fontSize: 14, alignItems: "center" }}><span style={{ fontWeight: 700, color: LU_COLOR }}>盧獨立時段</span><span style={{ color: "#8B7355" }}>14:00 - 20:45</span></div><LuFrontWeekGrid appts={luAppts} selDate={selDate} onCellClick={(d, t) => setLuBookingModal({ date: d, time: t })} luSlotCfg={luSlotCfg} /></>)}

      {page === "front" && frontTab === "lookup" && <div style={{ paddingTop: 20 }}><PhoneLookup onAlert={setAlertMsg} /></div>}
      {page === "admin-gate" && <PwGate onAuth={() => setPage("admin")} />}

      {/* ── ADMIN ── */}
      {isAdmin && adminTab === "schedule" && (<><NavCtrl selDate={selDate} setSelDate={setSelDate} viewMode={adminView} setViewMode={setAdminView} showDayView={true} /><ThFilterBar filterTh={filterTh} setFilterTh={setFilterTh} /><div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10, padding: "5px 12px", background: "#FFFDF5", borderRadius: 7, border: "1px solid #E0D5C1", fontSize: 13, alignItems: "center" }}>{THERAPISTS.map(t => (<span key={t.id} style={{ display: "flex", alignItems: "center", gap: 3 }}><span style={{ display: "inline-flex", width: 14, height: 14, borderRadius: "50%", background: t.color, color: "white", fontSize: 8, fontWeight: 700, alignItems: "center", justifyContent: "center" }}>{thLabel(t)}</span><span>{t.name}</span></span>))}<span style={{ borderLeft: "1px solid #D4C5A9", paddingLeft: 8, display: "flex", gap: 6 }}><span style={{ color: "#2E7D6F", fontWeight: 600 }}>■班內</span><span style={{ color: "#C2563A", fontWeight: 600 }}>┈班外</span><span style={{ color: "#FFD700", fontWeight: 600 }}>▮已報到</span></span></div>
        {copyMode && <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", background: "#5B6ABF", color: "white", borderRadius: 8, marginBottom: 10, fontSize: 14, fontWeight: 600 }}>
          📋 複製模式：點選任一可預約格即貼上「{copyMode.appt.patient}」
          <button onClick={() => setCopyMode(null)} style={{ marginLeft: "auto", padding: "4px 12px", borderRadius: 5, border: "1px solid rgba(255,255,255,0.4)", background: "rgba(255,255,255,0.15)", color: "white", cursor: "pointer", fontSize: 12 }}>✕ 取消</button>
        </div>}
        {adminView === "day" ? <AdminDayView appts={appts} luAppts={luAppts} selDate={selDate} filterTh={filterTh} cs={cs} onCellClick={(d, t) => {
          if (copyMode) { executePaste(d, t, "appts"); }
          else { setBookingModal({ date: d, time: t }); }
        }} onApptClick={a => setAdminDetailModal(a)} mainSlotCfg={mainSlotCfg} setMainSlotCfg={fireSetMainSlotCfg} luSlotCfg={luSlotCfg} /> : <AdminWeekGrid appts={appts} selDate={selDate} onCellClick={(d, t) => {
          if (copyMode) { executePaste(d, t, "appts"); }
          else { setBookingModal({ date: d, time: t }); }
        }} onApptClick={a => setAdminDetailModal(a)} filterTh={filterTh} cs={cs} mainSlotCfg={mainSlotCfg} />}</>)}

      {isAdmin && adminTab === "lu" && (<><NavCtrl selDate={selDate} setSelDate={setSelDate} viewMode={luAdminView} setViewMode={setLuAdminView} showDayView={true} />
        {copyMode && <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", background: LU_COLOR, color: "white", borderRadius: 8, marginBottom: 10, fontSize: 14, fontWeight: 600 }}>
          📋 複製模式：點選任一可預約格即貼上「{copyMode.appt.patient}」
          <button onClick={() => setCopyMode(null)} style={{ marginLeft: "auto", padding: "4px 12px", borderRadius: 5, border: "1px solid rgba(255,255,255,0.4)", background: "rgba(255,255,255,0.15)", color: "white", cursor: "pointer", fontSize: 12 }}>✕ 取消</button>
        </div>}
        {luAdminView === "day" ? <LuAdminDayView appts={luAppts} selDate={selDate} onCellClick={(d, t) => {
          if (copyMode) { executePaste(d, t, "luAppts"); }
          else { setLuBookingModal({ date: d, time: t }); }
        }} onApptClick={a => setLuDetailModal(a)} luSlotCfg={luSlotCfg} setLuSlotCfg={fireSetLuSlotCfg} />
        : <LuAdminWeekGrid appts={luAppts} selDate={selDate} onCellClick={(d, t) => {
          if (copyMode) { executePaste(d, t, "luAppts"); }
          else { setLuBookingModal({ date: d, time: t }); }
        }} onApptClick={a => setLuDetailModal(a)} luSlotCfg={luSlotCfg} />}</>)}

      {isAdmin && adminTab === "salary" && <SalarySummary appts={appts} luAppts={luAppts} cs={cs} onMonthChange={m => { const [y, mo] = m.split("-").map(Number); ensureRangeCovers(`${y}-${String(mo).padStart(2,"0")}-01`); ensureRangeCovers(`${y}-${String(mo).padStart(2,"0")}-31`); }} />}
      {isAdmin && adminTab === "shifts" && <ShiftEditor customShifts={cs} setCustomShifts={fireSetCs} />}
      {isAdmin && adminTab === "lookup" && <AdminLookup appts={appts} luAppts={luAppts} onApptClick={a => setAdminDetailModal(a)} onLuApptClick={a => setLuDetailModal(a)} />}
    </main>

    {/* ── MODALS ── */}
    <Modal open={!!bookingModal} onClose={() => setBookingModal(null)} title={bookingModal?.addExtra ? "外加預約" : "新增預約"}>{bookingModal && <BookingForm date={bookingModal.date} time={bookingModal.time} appts={appts} onBook={handleBook} onClose={() => setBookingModal(null)} isAdmin={isAdmin} cs={cs} mainSlotCfg={mainSlotCfg} addExtra={bookingModal.addExtra} patientDB={patientDB} />}</Modal>
    <Modal open={!!luBookingModal} onClose={() => setLuBookingModal(null)} title="盧獨立時段預約">{luBookingModal && <LuBookingForm date={luBookingModal.date} time={luBookingModal.time} appts={luAppts} onBook={handleLuBook} onClose={() => setLuBookingModal(null)} isAdmin={isAdmin} luSlotCfg={luSlotCfg} patientDB={patientDB} />}</Modal>
    <Modal open={!!adminDetailModal} onClose={() => setAdminDetailModal(null)} title="預約管理">{adminDetailModal && <AdminDetail appt={adminDetailModal} appts={appts} onClose={() => setAdminDetailModal(null)} onDelete={handleDelete} onUpdate={handleUpdate} onAlert={setAlertMsg} onCopyDates={handleCopyDates} onStartCopy={a => { setCopyAskModal({ appt: a, isLu: false }); setAdminDetailModal(null); }} onAddExtra={(a) => { setAdminDetailModal(null); setBookingModal({ date: new Date(a.date), time: a.time, addExtra: true }); }} />}</Modal>
    <Modal open={!!luDetailModal} onClose={() => setLuDetailModal(null)} title="盧獨立時段預約管理">{luDetailModal && <LuAdminDetail appt={luDetailModal} appts={luAppts} onClose={() => setLuDetailModal(null)} onDelete={handleLuDelete} onUpdate={handleLuUpdate} onAlert={setAlertMsg} onCopyDates={handleLuCopyDates} onStartCopy={a => { setCopyAskModal({ appt: a, isLu: true }); setLuDetailModal(null); }} />}</Modal>
    <AlertModal open={!!alertMsg} message={alertMsg} onClose={() => setAlertMsg("")} />
    {/* Copy ask: copy therapist info? */}
    <Modal open={!!copyAskModal} onClose={() => setCopyAskModal(null)} title="複製選項">
      {copyAskModal && <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "4px 0" }}>
        <div style={{ fontSize: 14, color: "#3D2B1F", lineHeight: 1.7 }}>
          複製「<strong>{copyAskModal.appt.patient}</strong>」時，是否一併複製治療師及班別設定？
        </div>
        <button onClick={() => {
          const isLu = copyAskModal.isLu;
          setCopyMode({ appt: copyAskModal.appt, isLu, copyTh: true });
          setAdminTab(isLu ? "lu" : "schedule");
          setAlertMsg("📋 複製模式（含治療師）：點選目標格貼上");
          setCopyAskModal(null);
        }} style={{ padding: "11px 0", borderRadius: 8, border: "1.5px solid #5B6ABF", background: "#EEEEFF", color: "#5B6ABF", cursor: "pointer", fontWeight: 700, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>
          ✅ 是，連同治療師一起複製
        </button>
        <button onClick={() => {
          const isLu = copyAskModal.isLu;
          setCopyMode({ appt: copyAskModal.appt, isLu, copyTh: false });
          setAdminTab(isLu ? "lu" : "schedule");
          setAlertMsg("📋 複製模式（僅患者資料）：點選目標格貼上");
          setCopyAskModal(null);
        }} style={{ padding: "11px 0", borderRadius: 8, border: "1.5px solid #D4C5A9", background: "#FFFDF5", color: "#5A4A3A", cursor: "pointer", fontWeight: 600, fontSize: 14, fontFamily: "'Noto Sans TC', sans-serif" }}>
          👤 否，只複製患者資料
        </button>
        <button onClick={() => setCopyAskModal(null)} style={{ padding: "8px 0", borderRadius: 8, border: "none", background: "transparent", color: "#B5A898", cursor: "pointer", fontSize: 13 }}>取消</button>
      </div>}
    </Modal>
    {/* Lu morning/afternoon choice */}
    <Modal open={luChoiceModal} onClose={() => setLuChoiceModal(false)} title="請問想預約盧老師上午或午後時段？">
      <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "10px 0" }}>
        <p style={{ fontSize: 14, color: "#3D2B1F", margin: "0 0 8px 0", textAlign: "center" }}>請選擇盧治療師的預約時段</p>
        <button onClick={() => { setLuChoiceModal(false); setFilterTh("B"); }} style={{ padding: 14, borderRadius: 9, border: "1.5px solid #2E7D6F", background: "#FFFDF5", color: "#2E7D6F", cursor: "pointer", fontWeight: 700, fontSize: 15, fontFamily: "'Noto Sans TC', sans-serif" }}>🌅 上午（一般預約時段）</button>
        <button onClick={() => { setLuChoiceModal(false); setFilterTh(null); setFrontTab("lu"); }} style={{ padding: 14, borderRadius: 9, border: `1.5px solid ${LU_COLOR}`, background: "#E8F5F0", color: LU_COLOR, cursor: "pointer", fontWeight: 700, fontSize: 15, fontFamily: "'Noto Sans TC', sans-serif" }}>🌆 午後（盧獨立時段 14:00-20:45）</button>
      </div>
    </Modal>
  </div>);
}
