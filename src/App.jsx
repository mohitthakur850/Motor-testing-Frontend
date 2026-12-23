import { useEffect, useRef, useState } from "react";
import axiosLibrary from "axios";
import "./App.css";

const API = "http://127.0.0.1:8000";
const axios = axiosLibrary.create();
let localAccessKey = "";
axios.interceptors.request.use(config => {
  if (new URL(config.url, API).origin !== API) throw new Error("Only the local backend is allowed");
  if (!localAccessKey) throw new Error("Enter the access key shown in the local backend terminal.");
  config.headers["X-Vending-Key"] = localAccessKey;
  return config;
});
const MOTORS = Array.from({ length: 6 }, (_, i) =>
  Array.from({ length: i < 3 ? 5 : 10 }, (_, j) => (i + 1) * 100 + j)
).flat();
// 100–102 observed in previous logs. Other slots are a provisional pattern.
const requestMotor = (hex) => {
  const p = String(hex || "").trim().toUpperCase().split(/\s+/);
  if (p.length !== 5 || p[0] !== "BB" || p[1] !== "02" || p[2] !== "09" || !/^[1-6][0-9]$/.test(p[3])) return null;
  const motor = Number(p[3][0]) * 100 + Number(p[3][1]);
  return MOTORS.includes(motor) ? motor : null;
};

// Timing is a diagnostic estimate based on controller traffic, not a sensor
// measurement. A supported red timing alert may request a native stop; never starts motion.
const LIMITS = { fast: 2000, slow: 4000, next: 7000 };
const batchOrder = motor => { const i=MOTORS.indexOf(Number(motor)); return i<0?[]:[...MOTORS.slice(i),...MOTORS.slice(0,i)]; };
const terminal = icon => icon==="done" || icon==="native-red";
const YEAR_MS = 366 * 86400000;
function logMillis(value) {
  const m = /^(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(String(value || "").trim());
  if (!m) return null;
  const [, mo, day, h, min, sec, ms] = m.map((v, i) => i === 0 ? v : Number(v));
  if (mo < 1 || mo > 12 || day < 1 || day > 31 || h > 23 || min > 59 || sec > 59) return null;
  const result = new Date(Date.UTC(2000, mo - 1, day, h, min, sec, ms));
  return result.getUTCMonth() === mo - 1 && result.getUTCDate() === day ? result.getTime() : null;
}
function elapsedLog(a, b) {
  if (a == null || b == null) return null;
  let d = b - a;
  // A December 31 → January 1 rollover, not arbitrary backward clock jumps.
  if (d < -YEAR_MS + 86400000) d += YEAR_MS;
  return d >= 0 && d <= 3600000 ? d : null;
}
function timingStatus(row) {
  if(row?.source === "screen") return nativeStatus(row);
  if (!row) return { label: "Pending", color: "#94a3b8", bg: "#1e293b", severity: 0 };
  if (row.uncertain) return { label: "Unverified", color: "#c4b5fd", bg: "#312e51", severity: 0 };
  if (row.duration > LIMITS.slow || row.interval > LIMITS.next || row.noResponse || row.noNext) {
    const label = row.noResponse ? "No response observed" : row.noNext ? "Next request delayed" : row.duration > LIMITS.slow ? "Slow response" : "Cycle delay";
    return { label, color: "#f87171", bg: "#450a0a", severity: 3 };
  }
  if (row.duration !== null && row.duration < LIMITS.fast) return { label: "Too fast", color: "#facc15", bg: "#422e08", severity: 2 };
  if (row.duration !== null) return { label: "Normal timing", color: "#4ade80", bg: "#052e20", severity: 1 };
  return { label: "Awaiting response", color: "#7dd3fc", bg: "#12304b", severity: 0 };
}
const seconds = value => value == null ? "—" : `${(value / 1000).toFixed(2)} s`;
function timingSnapshot(session) {
  return { rows: session.timingRows.map(row => ({ ...row })), note: session.timingNote || "" };
}
function timingEvent(session, event, observedAt) {
  if (session.timingClosed) return;
  const p = String(event.hex || "").trim().toUpperCase().split(/\s+/);
  const request = event.type === "REQUEST" && p[0] === "BB" && p[1] === "02" && p[2] === "00";
  const response = event.type === "RESPONSE" && p[0] === "AA" && p[1] === "02" && p[2] === "00";
  if (!request && !response) return;
  const rows = session.timingRows;
  const last = rows.at(-1);
  const close = note => {
    if (last) last.uncertain = true;
    session.timingClosed = true; session.timingNote = note;
  };
  if (event.checksum_valid !== true) {
    close("Invalid motor frame; timing pairing is uncertain. Check native results."); return;
  }
  const stamp = logMillis(event.time);
  if (stamp == null) { close("Missing or invalid log timestamp; timing suspended."); return; }
  if (request) {
    if (p.length !== 5 || !/^[0-9A-F]{2}$/.test(p[3])) { close("Invalid repeat request format."); return; }
    if (!session.address) session.address=p[3];
    if (session.address!==p[3]) { close("Repeat controller address changed; timing suspended."); return; }
    if (last) {
      last.interval = elapsedLog(last.start, stamp);
      last.noNext = false;
      if (last.end === null) {
        last.noResponse = last.interval !== null && last.interval > LIMITS.slow;
        close("Another request arrived before the previous response; later responses cannot be safely paired."); return;
      }
      last.idle = elapsedLog(last.end, stamp);
      if (last.interval === null || last.idle === null) { close("Log clock/order changed; timing suspended."); return; }
    }
    if (rows.length >= 45) { close("More than 45 requests observed; cycle mapping is uncertain."); return; }
    rows.push({ start: stamp, end: null, duration: null, interval: null, idle: null, firstSeen: observedAt, responseSeen: null, noResponse: false, noNext: false, uncertain: false });
  } else if (response) {
    if (p.length !== 6 || p[3]!==session.address || p[4]!=="01") { close("Unexpected repeat response/address; timing suspended."); return; }
    if (!last || last.end !== null) { close("Unpaired motor response; cycle mapping is uncertain."); return; }
    const duration = elapsedLog(last.start, stamp);
    if (duration === null) { close("Response timestamp/order is uncertain."); return; }
    last.end = stamp; last.duration = duration; last.noResponse = false; last.responseSeen = observedAt;
  }
}
// Only flag a missing event after another successful log poll began past the
// threshold. Polling lag means these are delayed, provisional traffic alerts.
function timingWatch(session, pollStarted) {
  if (session.timingClosed) return;
  const row = session.timingRows.at(-1);
  if (!row) return;
  if (row.end === null && pollStarted - row.firstSeen > LIMITS.slow) row.noResponse = true;
  if (row.end !== null && session.timingRows.length < 45 && pollStarted - row.firstSeen > LIMITS.next) row.noNext = true;
}

// Native icon timing fallback; only conservative observed bounds can request a stop.
const NATIVE_GAP = 3000;
function iconState(pixels) {
  let green=0, blue=0, red=0, white=0;
  const n=pixels.length/4;
  for(let i=0;i<pixels.length;i+=4){
    const [r,g,b]=[pixels[i],pixels[i+1],pixels[i+2]];
    if(r>218 && g>218 && b>218) white++;
    if(g>r+35 && g>b+20) green++;
    if(b>r+45 && g>r+20) blue++;
    if(r>g+45 && r>b+35) red++;
  }
  // Only interpret the white icon region of the observed native layout.
  if(white/n<0.40) return "unknown";
  const colors=[ [green,"done"], [red,"native-red"], [blue,"running"] ].sort((a,b)=>b[0]-a[0]);
  if(colors[0][0]/n>=0.018 && colors[1][0]/n<0.018) return colors[0][1];
  return colors[0][0]/n<0.008 ? "idle" : "unknown";
}
async function readNativeIcons(blob){
  const bmp=await createImageBitmap(blob);
  try {
    if(bmp.width!==1080 || bmp.height!==1920) return null;
    const canvas=document.createElement("canvas"); canvas.width=1080; canvas.height=1920;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    if(!ctx) return null;
    ctx.drawImage(bmp,0,0);
    return Array.from({length:45},(_,i)=>iconState(ctx.getImageData(74+(i%5)*216,110+Math.floor(i/5)*154,67,67).data));
  } finally {bmp.close();}
}
const newNative = motor => ({motor, rows:Array.from({length:45},()=>({state:"unknown", lastIdle:null, firstRun:null,lastRun:null, duration:null,interval:null,idle:null, source:"screen", noResponse:false, noNext:false})),lastFrame:null, baselineClean:false, terminalFrames:0});
function nativeStep(session, icons, frame){
  const {lo,hi}=frame;
  if(!icons || icons.length!==45 || icons.filter(x=>x==="unknown").length>8 || hi-lo>2500){session.lastFrame=null;session.terminalFrames=0;for(const r of session.rows){if(!r.finished){r.noResponse=false;r.firstRun=null;r.lastRun=null;r.lastIdle=null;}r.noNext=false;}return false;}
  const prev=session.lastFrame;
  const continuous=!!prev && hi-prev.hi<=NATIVE_GAP;
  // Capture interval bounds include network latency, not just polling interval.
  for(let i=0;i<45;i++){
    const r=session.rows[i], v=icons[i];
    if(r.finished) continue;
    if(v==="unknown") {r.lastIdle=null;r.firstRun=null;r.lastRun=null;r.noResponse=false;r.startLo=null;r.startHi=null;r.state="unknown";continue;}
    if(!continuous){r.lastIdle=null;r.firstRun=null;r.lastRun=null;r.noResponse=false;r.startLo=null;r.startHi=null;}
    if(v==="idle"){
      if(r.state==="running") {r.firstRun=null;r.lastRun=null;r.noResponse=false;r.startLo=null;r.startHi=null;}
      r.lastIdle=frame; r.state=v;
    } else if(v==="running"){
      if(!r.firstRun){r.firstRun=frame;r.startLo=r.lastIdle?.lo??null;r.startHi=hi;}
      r.lastRun=frame; r.state=v;
      r.lower=Math.max(0,lo-r.firstRun.hi);
      r.noResponse=r.lower>LIMITS.slow;
    } else if(v==="done" || v==="native-red"){
      r.state=v;r.finished=true;r.noResponse=false;
      if(continuous && r.firstRun && r.lastRun){
        r.lower=Math.max(0,r.lastRun.lo-r.firstRun.hi);
        if(r.startLo!==null){
          r.upper=Math.max(r.lower,hi-r.startLo);
          r.duration=(r.lower+r.upper)/2;
        }
      }
      r.finishLo=r.lastRun?.lo??null;r.finishHi=hi;
    }
  }
  for(let i=0;i<44;i++){
    const a=session.rows[i],b=session.rows[i+1];
    if(a.startLo!=null && b.startLo!=null && a.startHi!=null && b.startHi!=null){
      a.intervalLower=Math.max(0,b.startLo-a.startHi);a.intervalUpper=Math.max(a.intervalLower,b.startHi-a.startLo);a.interval=(a.intervalLower+a.intervalUpper)/2;
      if(a.finishLo!=null){a.idle=(Math.max(0,b.startLo-a.finishHi)+Math.max(0,b.startHi-a.finishLo))/2;}
      a.noNext=false;
    } else if(continuous && a.finished && a.startHi!=null && b.state==="idle") {
      a.noNext=lo-a.startHi>LIMITS.next;
    }
  }
  session.terminalFrames=session.baselineClean && icons.every(terminal) ? (continuous ? session.terminalFrames+1 : 1) : 0;
  session.lastFrame=frame;return true;
}
function nativeStatus(r){
  const base={color:"#94a3b8",bg:"#1e293b",severity:0};
  if(r.state==="unknown"||r.state==="idle") return {...base,label:"Pending / not observed"};
  if(r.noResponse||r.noNext||r.lower>LIMITS.slow||r.intervalLower>LIMITS.next) return {label:r.noNext||r.intervalLower>LIMITS.next?"Next cycle late (observed)":"Slow (>4s observed)",color:"#f87171",bg:"#450a0a",severity:3};
  if(r.state==="running") return {label:"Running · screen",color:"#38bdf8",bg:"#12304b",severity:0};
  if(r.state==="native-red") return {label:"Native red icon · verify result",color:"#f87171",bg:"#450a0a",severity:3};
  if(r.duration==null) return {label:"Timing missed · suspected fast (not measured)",color:"#facc15",bg:"#422e08",severity:2};
  if(r.upper<LIMITS.fast) return {label:"Too fast (<2s observed)",color:"#facc15",bg:"#422e08",severity:2};
  if(r.lower>=LIMITS.fast && r.upper<=LIMITS.slow && (r.intervalUpper==null||r.intervalUpper<=LIMITS.next)) return {label:"Normal timing (observed)",color:"#4ade80",bg:"#052e20",severity:1};
  // Estimated threshold crossings are labelled; they are not verified faults.
  if(r.duration>LIMITS.slow||r.interval>LIMITS.next) return {label:"Possible delay · estimate",color:"#f87171",bg:"#450a0a",severity:3};
  if(r.duration<LIMITS.fast) return {label:"Possibly fast · estimate",color:"#facc15",bg:"#422e08",severity:2};
  return {label:"Normal timing · estimate (boundary uncertain)",color:"#4ade80",bg:"#052e20",severity:1};
}
function mergedTiming(log, visual, motor){
  const rows=Array.from({length:45},(_,i)=>{
    const l=log.rows[i],v=visual?.[i];
    // Avoid assigning inferred HEX rows to native indices once visual results disagree.
    if(v?.state==="native-red") return v;
    if(l && !l.uncertain && l.duration!=null) return {...l,source:"HEX"};
    if(v && (v.duration!=null || v.lower>0 || v.state==="running" || v.noNext)) return v;
    return v && v.finished ? v : l && !l.uncertain ? {...l,source:"HEX"}:v||null;
  });
  return {...log,rows};
}

// Do not stop on missing screenshots, uncertain pairings or midpoint estimates alone.
function stopAlert(motor, logRows, nativeRows) {
  for (let i = 0; i < 45; i++) {
    const v = nativeRows?.[i], l = logRows?.[i];
    if(v?.state==="native-red") return {cycle:i+1,reason:"Native fault icon",source:"Native screen"};
    if ((!l || l.uncertain || l.duration==null) && v && (v.noResponse || v.lower > LIMITS.slow || v.noNext || v.intervalLower > LIMITS.next)) {
      return { cycle: i + 1, reason: v.noNext || v.intervalLower > LIMITS.next ? "Next cycle delayed" : "Slow cycle", source: "Native screen observed bound" };
    }
    if (l && !l.uncertain && (l.duration > LIMITS.slow || l.interval > LIMITS.next || l.noResponse || l.noNext)) {
      return { cycle: i + 1, reason: l.noNext || l.interval > LIMITS.next ? "Next cycle delayed" : l.noResponse ? "Response overdue" : "Slow response", source: "Controller log" };
    }
  }
  return null;
}
function CycleIcon({kind}) {
  return <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === "normal" ? <><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></> : kind === "red" || kind === "yellow" ? <><path d="M10.3 4.5a2 2 0 0 1 3.4 0l7.1 13a2 2 0 0 1-1.7 3H4.9a2 2 0 0 1-1.7-3z"/><path d="M12 9v4m0 3h.01"/></> : kind === "running" ? <><path d="M20 8a8 8 0 0 0-14-2L3 9m0-5v5h5M4 16a8 8 0 0 0 14 2l3-3m0 5v-5h-5"/></> : <circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>}
  </svg>;
}
function cycleDisplay(row) {
  const st = timingStatus(row);
  const kind = st.severity===3 ? "red" : st.severity===2 ? "yellow" : st.severity===1 ? "normal" : row?.state==="running" || (row && row.source!=="screen" && row.end===null && !row.uncertain) ? "running" : "pending";
  const late = row?.noNext || row?.intervalLower>LIMITS.next || row?.interval>LIMITS.next;
  const val = late ? row?.interval : row?.duration;
  const lower = late ? row?.intervalLower : row?.lower;
  const value = val!=null ? `${row?.source==="screen"?"~":""}${(val/1000).toFixed(1)}s` : lower>0 ? `≥${(lower/1000).toFixed(1)}s` : kind==="running" ? "Running" : "—";
  const label = kind==="red" ? (row?.state==="native-red" ? "Native red · verify" : late ? "Cycle delay" : row?.noResponse ? "Response overdue" : "Slow response") : kind==="yellow" ? (row?.finished && row.duration==null ? "Suspected fast · missed" : "Too fast") : kind==="normal" ? "Normal" : kind==="running" ? "Testing" : row?.finished ? "Timing missed" : row?.uncertain ? "Unverified" : "Pending";
  return {kind,value,label: row?.source === "screen" && st.label.includes("estimate") ? `${label} (est.)` : label,detail:st.label};
}

const eventKey = e => JSON.stringify([e.time, e.type, e.hex]);
const liveStyle = s => {
  if (s === "RUNNING" || s === "RUNNING?" || s === "TESTING") return { background: "#3b2f0a", borderColor: "#f59e0b", color: "#fbbf24" };
  if (s === "RESPONSE" || s === "RESPONSE?") return { background: "#12304b", borderColor: "#38bdf8", color: "#7dd3fc" };
  if (s === "AWAITING_VERIFICATION" || s === "VERIFICATION_REPORTED" || s === "VERIFY_SUBMITTED") return { background: "#3b2f0a", borderColor: "#f59e0b", color: "#fde68a" };
  if (s === "UNVERIFIED" || s === "UNKNOWN") return { borderColor: "#a78bfa", color: "#c4b5fd" };
  return {};
};
const errorText = (e) => {
  const d = e.response?.data?.detail;
  return typeof d === "string" ? d : d ? JSON.stringify(d) : e.message || "Request failed";
};

// Local arithmetic only: no eval or external network. Submission requires explicit on-site authorization.
function localMathAnswer(question) {
  const match = /^What is\s+(-?\d{1,6})\s*([+−–-])\s*(-?\d{1,6})\s*\?$/i.exec(String(question || "").trim());
  if (!match) return "";
  const a = Number(match[1]), b = Number(match[3]);
  const result = match[2] === "+" ? a + b : a - b;
  return /^-?\d{1,8}$/.test(String(result)) ? String(result) : "";
}

export default function App() {
  const [ip, setIp] = useState("");
  const [accessKey, setAccessKey] = useState("");
  const [onSite, setOnSite] = useState(false);
  const [connected, setConnected] = useState(false);
  const [details, setDetails] = useState(null);
  const [screen, setScreen] = useState("UNKNOWN");
  const [selected, setSelected] = useState(102);
  const [batch,setBatch]=useState(null);
  const batchPermit=useRef(null);
  const [batchArmed,setBatchArmed]=useState(false);
  const disarmBatch=()=>{batchPermit.current=null;setBatchArmed(false);};
  const armBatch=()=>{const permit={ip:ip.trim()};batchPermit.current=permit;setBatchArmed(true);return permit;};
  const [historyReady,setHistoryReady]=useState(false);
  const [historyNotice,setHistoryNotice]=useState("");
  const historyRef=useRef(null);
  const [viewBin,setViewBin]=useState(null);
  const nextBin = motor => {const order=batch?.order || batchOrder(motor);const i=order.indexOf(Number(motor));return i<0?null:order.slice(i+1).find(n=>!batch?.done?.includes(n))??null;};
  const recordDone = motor => setBatch(old=>old?{...old,done:[...new Set([...old.done,Number(motor)])]}:old);
  const [diagnosticEvents, setDiagnosticEvents] = useState([]);
  const [previewSize, setPreviewSize] = useState(null);
  const [statuses, setStatuses] = useState({});
  const [logs, setLogs] = useState([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(null);
  const [monitoring, setMonitoring] = useState(false);
  const [events, setEvents] = useState([]);
  const [monitorError, setMonitorError] = useState("");
  const lock = useRef(false);
  const tracking = useRef(null);
  const [trackingNote, setTrackingNote] = useState("");
  const [currentMotor, setCurrentMotor] = useState(null);
  const [repeatCounts, setRepeatCounts] = useState({ requests: 0, responses: 0 });
  const [lastRepeatMotor, setLastRepeatMotor] = useState(null);
  const [timingByMotor, setTimingByMotor] = useState({});
  const nativeTracker = useRef(null);
  const faultStopLatch = useRef(false);
  const [faultStop, setFaultStop] = useState(null);
  const [nativeByMotor,setNativeByMotor] = useState({});
  const showTiming = motor => mergedTiming(timingByMotor[motor] || { rows: [], note: "" }, nativeByMotor[motor],motor);
  const timingMotor = viewBin ?? (pending?.mode === "REPEAT" ? pending.motor : lastRepeatMotor || selected);
  const timing = showTiming(timingMotor);
  const timingSummary = motor => showTiming(motor).rows.reduce((worst, row) => Math.max(worst, timingStatus(row).severity), 0);
  const saveTiming = session => setTimingByMotor(old => ({ ...old, [session.motor]: timingSnapshot(session) }));
  const closeTiming = () => { if(nativeTracker.current) nativeTracker.current.closed=true; const session = tracking.current; if (session?.mode === "REPEAT") { session.timingClosed = true; session.timingNote = session.timingNote || "Timing capture ended; observed alerts retained."; saveTiming(session); } };
  const [securityQuestion, setSecurityQuestion] = useState("");
  const [securityAnswer, setSecurityAnswer] = useState("");
  const [preview, setPreview] = useState("");
  const [previewError, setPreviewError] = useState("");
  const repeatReady = pending?.mode === "REPEAT" && pending.status === "REPEAT_READY" && screen === "REPEAT";
  const previewActive = connected && pending?.mode === "REPEAT" && ["REPEAT_READY", "TRIGGERED", "START_UNCERTAIN", "STOP_REQUESTED", "STOP_UNCERTAIN"].includes(pending.status) && screen === "REPEAT";
  useEffect(() => {
    if (!previewActive) { setPreview(""); setPreviewSize(null); setPreviewError(""); return; }
    let active = true, timer, url = "";
    const motor=String(pending.motor);
    const poll = async () => {
      try {
        const lo=performance.now();
        const { data } = await axios.get(`${API}/motor/repeat/preview`, { params: { ip: ip.trim() }, responseType: "blob", timeout: 12000 });
        const hi=performance.now();
        if(active){
          const session=nativeTracker.current;
          if(session && session.motor===motor && !session.closed){
            const icons=await readNativeIcons(data);
            if(active && nativeTracker.current===session && !session.closed){
              nativeStep(session,icons,{lo,hi});
              const rows=session.rows.map(r=>({...r}));
              setNativeByMotor(old=>({...old,[motor]:rows}));
            }
          }
        }
        if (active) {
          const next = URL.createObjectURL(data);
          if (url) URL.revokeObjectURL(url);
          url = next; setPreview(next); setPreviewError("");
        }
      } catch (e) { if (active) { if(nativeTracker.current && !nativeTracker.current.closed) {const session=nativeTracker.current; nativeStep(session,null,{lo:0,hi:0}); setNativeByMotor(old=>({...old,[session.motor]:session.rows.map(r=>({...r}))}));} setPreview(""); setPreviewError("Live screen unavailable. Check the machine directly."); } }
      finally { if (active) timer = setTimeout(poll, 500); }
    };
    poll(); return () => { active = false; clearTimeout(timer); if (url) URL.revokeObjectURL(url); };
  }, [previewActive, ip, pending?.motor]);

  useEffect(() => {
    if (!connected || !historyReady) return;
    const h=historyRef.current;
    if (!h || h.ip!==ip.trim() || h.failed) return;
    h.latest={statuses,logs,timingByMotor,nativeByMotor,batch,selected,lastRepeatMotor,faultStop};
    if(h.saving) return;
    h.saving=true;
    (async()=>{
      try {
        while(h.latest && !h.failed){
          const snapshot=h.latest;h.latest=null;
          const {data}=await axios.post(`${API}/motor/session-history`,{ip:h.ip,revision:h.revision,snapshot},{timeout:10000});
          h.revision=data.revision;h.lastSaved=snapshot;
          if(historyRef.current===h) setHistoryNotice("Saved in server RAM · survives browser refresh");
        }
      }catch(e){h.failed=true;if(historyRef.current===h)setHistoryNotice("History save failed: "+errorText(e)+". Reconnect after stopping; export visible results if needed.");}
      finally{h.saving=false;}
    })();
  },[connected,historyReady,ip,statuses,logs,timingByMotor,nativeByMotor,batch,selected,lastRepeatMotor,faultStop]);
  const exportHistory=()=>{
    const blob=new Blob([JSON.stringify({ip,statuses,logs,timingByMotor,nativeByMotor,batch},null,2)],{type:"application/json"});
    const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="motor-session-history.json";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  const readEvents = async () => {
    const { data } = await axios.get(`${API}/motor/activity`, {
      params: { ip: ip.trim() }, timeout: 25000
    });
    if (!data.connected || !Array.isArray(data.events)) throw new Error(data.error || "Motor activity unavailable");
    setDiagnosticEvents(Array.isArray(data.diagnostic_events) ? data.diagnostic_events : []);
    return data.events;
  };

  // Snapshot BEFORE triggering a test; never replay old logs into a new run.
  const beginTracking = async (mode, motor = null) => {
    tracking.current = null;
    if(mode==="REPEAT") {
      const n=newNative(String(motor));nativeTracker.current=n;
      try {
        const lo=performance.now();
        const {data}=await axios.get(`${API}/motor/repeat/preview`,{params:{ip:ip.trim()},responseType:"blob",timeout:12000});
        const hi=performance.now(),icons=await readNativeIcons(data);
        n.baselineClean=!!icons && icons.every(x=>x==="idle") && hi-lo<=2500;
        if(n.baselineClean) nativeStep(n,icons,{lo,hi});
      }catch{n.baselineClean=false;}
    }
    setCurrentMotor(null);
    setTrackingNote("Capturing pre-test log baseline...");
    setMonitoring(true);
    try {
      const initial = await readEvents();
      setEvents(initial);
      tracking.current = {
        mode, motor, seen: new Set(initial.map(eventKey)),
        lastKeys: initial.map(eventKey), waiting: null, repeatRequests: 0, repeatResponses: 0, timingRows: [], timingClosed: false, timingNote: ""
      };
      if (mode === "REPEAT") saveTiming(tracking.current);
      setTrackingNote("Live tracking enabled. Waiting for fresh matching motor frames; native icons update independently.");
    } catch (e) {
      setTrackingNote("Live tracking unavailable: " + errorText(e) + ". Use native results manually.");
    }
  };

  const processEvents = (session, list, pollStarted) => {
    if (!session || tracking.current !== session || session.timingClosed) return;
    const keys = list.map(eventKey);
    // If the rolling buffer no longer overlaps, ordering is uncertain.
    if (session.lastKeys.length && !session.lastKeys.some(k => keys.includes(k))) {
      if (session.mode === "REPEAT") { session.timingNote = "Log continuity lost; native screen timing continues."; session.timingClosed=true; saveTiming(session); }
      tracking.current = null;
      setCurrentMotor(null);
      setTrackingNote("Log continuity lost. Verify results on the machine; no automatic inference.");
      return;
    }
    session.lastKeys = keys;
    const changes = {};
    for (const event of list) {
      const key = eventKey(event);
      if (session.seen.has(key)) continue;
      session.seen.add(key);
      if (session.mode === "REPEAT") {
        const parts=String(event.hex||"").trim().toUpperCase().split(/\s+/);
        if(parts[1]!=="02" || parts[2]!=="00") {session.timingClosed=true;session.timingNote="Unexpected motor frame during repeat test; automatic continuation paused.";continue;}
        timingEvent(session,event,performance.now());
        continue;
      }
      if (event.type === "REQUEST") {
        if (session.waiting) changes[session.waiting.motor] = "UNVERIFIED";
        session.waiting = null;
        setCurrentMotor(null);
        const motor = event.checksum_valid === true ? requestMotor(event.hex) : null;
        if (motor === null || (["SINGLE", "REPEAT"].includes(session.mode) && motor !== Number(session.motor))) {
          setTrackingNote("Unmapped or unexpected request; verify native result.");
          continue;
        }
        const tentative = motor > 102;
        session.waiting = { motor, tentative };
        if (session.mode === "REPEAT") session.repeatRequests += 1;
        changes[motor] = tentative ? "RUNNING?" : "RUNNING";
        setCurrentMotor(motor);
      } else if (event.type === "RESPONSE") {
        const waiting = session.waiting;
        session.waiting = null;
        setCurrentMotor(null);
        if (!waiting) continue;
        const p = String(event.hex || "").trim().toUpperCase().split(/\s+/);
        const valid = event.checksum_valid === true && p.length === 6 &&
          p[0] === "AA" && p[1] === "02" && p[2] === "09";
        if (session.mode === "REPEAT" && valid) session.repeatResponses += 1;
        changes[waiting.motor] = valid ? (waiting.tentative ? "RESPONSE?" : "RESPONSE") : "UNVERIFIED";
      }
    }
    if (session.mode === "REPEAT") {
      if (!session.timingRows.length) session.timingNote = "No matching HEX frames yet; native screen timing fallback runs independently.";
      else if (!session.timingClosed) session.timingNote = "";
      timingWatch(session, pollStarted); saveTiming(session);
      const counted=session.timingRows.filter(r=>r.duration!=null&&!r.uncertain).length;
      setRepeatCounts({ requests:session.timingRows.length, responses:counted });
      setCurrentMotor(session.timingRows.at(-1)?.end===null?Number(session.motor):null);
      if(!session.timingClosed && session.timingRows.length) changes[session.motor]=session.timingRows.at(-1).end===null?"RUNNING":"RESPONSE";
    }
    if (Object.keys(changes).length) {
      setStatuses(old => {
        const next = { ...old };
        for (const [motor, status] of Object.entries(changes)) {
          next[motor] = status;
        }
        return next;
      });
    }
  };

  const post = async (path, body = {}) => (await axios.post(`${API}${path}`, { ip: ip.trim(), ...body }, { timeout: 180000 })).data;
  const log = (motor, status, detail) => setLogs(old => [{ time: new Date().toLocaleTimeString(), motor, status, detail }, ...old]);
  const updateStatus = (motor, status) => setStatuses(old => ({ ...old, [motor]: status }));
  const action = async (fn) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try { await fn(); } catch (e) { setMessage(errorText(e)); }
    finally { setBusy(false); lock.current = false; }
  };
  const readScreen = async () => {
    const { data } = await axios.get(`${API}/motor/check-live`, { params: { ip: ip.trim() }, timeout: 120000 });
    setScreen(data.screen);
    const question = data.screen === "SECURITY_CHECK" ? (data.security_question || "") : "";
    setSecurityQuestion(question);
    // Prefill only here. A separately authorized repeat action controls submission and START.
    setSecurityAnswer(question ? localMathAnswer(question) : "");
    if (data.pending && data.pending.ip === ip.trim()) setPending(data.pending);
    return data;
  };
  const connect = () => action(async () => {
    disarmBatch();
    if (!ip.trim()) { setMessage("Enter machine IP"); return; }
    if (!accessKey.trim() || !onSite) { setMessage("Enter the local backend access key and confirm the authorized on-site machine."); return; }
    localAccessKey = accessKey.trim();
    try {
      await axios.get(`${API}/health`, { timeout: 10000 });
    } catch (e) {
      if (!e.response) throw new Error("Local backend unavailable. Start Python on this laptop and allow Local Network Access for this website.");
      throw e;
    }
    const data = await post("/connect");
    tracking.current = null; setTrackingNote(""); setCurrentMotor(null);
    setHistoryReady(false);
    const {data: saved}=await axios.get(`${API}/motor/session-history`,{params:{ip:ip.trim()},timeout:10000});
    const old=saved.snapshot||{};
    historyRef.current={ip:ip.trim(),revision:saved.revision,latest:null,saving:false,failed:false};
    setFaultStop(old.faultStop||null);faultStopLatch.current=!!old.faultStop;
    setRepeatCounts({requests:0,responses:0});setLastRepeatMotor(old.lastRepeatMotor||null);
    setTimingByMotor(old.timingByMotor||{});setNativeByMotor(old.nativeByMotor||{});nativeTracker.current=null;
    setStatuses(old.statuses||{});setLogs(old.logs||[]);setBatch(old.batch||null);setSelected(MOTORS.includes(Number(old.selected))?Number(old.selected):102);setViewBin(null);
    setDetails(data); setScreen("UNKNOWN");setEvents([]);
    const { data: state } = await axios.get(`${API}/motor/state`);
    setPending(state.pending || null);setConnected(true);setHistoryReady(true);
    setMessage("ADB connected. Open the authorized maintenance screen.");
    try { await readScreen(); } catch (e) { setMessage("Connected; screen check: " + errorText(e)); }
  });
  const disconnect = () => {
    if (busy || pending) return;
    disarmBatch();
    tracking.current = null; setTrackingNote(""); setCurrentMotor(null);
    setHistoryReady(false); setConnected(false); setDetails(null); setScreen("UNKNOWN"); setMonitoring(false); setEvents([]);
    setMessage("Dashboard disconnected. Enter the next approved machine IP and click Save & Connect. ADB may remain connected.");
  };
  const checkScreen = () => action(async () => {
    const data = await readScreen();
    setMessage(`Screen: ${data.screen}` + (data.slot_value ? ` | Slot: ${data.slot_value}` : ""));
  });
  // Open the native question for an explicitly selected bin. This never starts motion.
  const openRepeatFor = async (motor) => {
    faultStopLatch.current=false; setFaultStop(null);
    setRepeatCounts({ requests: 0, responses: 0 });
    setLastRepeatMotor(motor);
    setTimingByMotor(old => ({ ...old, [motor]: { rows: [], note: "Awaiting fresh test activity." } }));
    nativeTracker.current=null; setNativeByMotor(old=>({...old,[motor]:[]}));
    setSecurityQuestion(""); setSecurityAnswer("");
    tracking.current = null; setTrackingNote("");
    setPending({ ip: ip.trim(), mode: "REPEAT", motor, status: "UNVERIFIED" });
    updateStatus(motor, "TESTING");
    try {
      const data = await post("/motor/repeat/start", { motor, confirmed: true });
      setPending(data);
      setStatuses(old => ({ ...old, [motor]: old[motor] === "TESTING" ? data.status : old[motor] }));
      log(motor, data.status, "Native repeated vend test: " + data.message);
      setMessage(data.message);
      try { return await readScreen(); } catch (e) { setMessage(data.message + " — use Refresh Question: " + errorText(e)); return null; }
    } catch (e) {
      updateStatus(motor, "UNVERIFIED"); log(motor, "UNVERIFIED", errorText(e));
      setMessage(errorText(e) + " — check machine before retrying.");
    }
  };
  const startRepeatFor = motor => action(async () => {
    if (!connected || !historyReady || pending || screen !== "DIAGNOSTICS") return;
    if (!window.confirm(`Start supervised batch from bin ${motor}? Authorize up to 45 bins, 45 cycles each. Confirm ALL slots empty, guards fitted, no customers, clear moving parts, machine stationary, approved physical stop available. Remain present throughout. Completed bins advance automatically even with historical timing warnings; active fault or uncertain completion pauses.`)) return;
    if(batch && batch.done.length<batch.order.length){
      const expected=batch.order.find(n=>!batch.done.includes(n));
      if(Number(motor)!==expected){setSelected(expected);setMessage(`Batch already queued. Next unfinished bin: ${expected}.`);return;}
    } else setBatch({order:batchOrder(motor),done:[]});
    setViewBin(null);
    const permit=armBatch();
    const authorizedAt = Date.now();
    const checked = await openRepeatFor(String(motor));
    await continueAuthorizedRepeat(String(motor), checked, authorizedAt,permit);
  });
  const startRepeat = () => startRepeatFor(selected);
  const selectMotor = motor => {
    setSelected(motor);
    setViewBin(motor);
  };
  const continueAuthorizedRepeat = async (motor, checked, authorizedAt,permit=null) => {
    if(permit && batchPermit.current!==permit) return;
    const question = checked?.security_question || "";
    const answer = localMathAnswer(question);
    if (checked?.screen !== "SECURITY_CHECK" || checked.pending?.mode !== "REPEAT" || String(checked.pending.motor) !== motor || checked.pending.ip !== ip.trim() || checked.pending.status !== "AWAITING_VERIFICATION" || !answer || Date.now() - authorizedAt > 60000) {
      disarmBatch();setMessage("Native question or authorization not confirmed. Batch paused; check screen."); return;
    }
    await verifyAndRun(motor, question, answer, authorizedAt,permit);
  };

  // Completion is a screen observation, not a physical stopped signal.
  // Automatic STOP/selection never clears the server's pending-motion interlock.
  const nextRepeatBin = () => action(async () => {
    disarmBatch();
    if(!connected || pending?.mode!=="REPEAT" || pending.status!=="STOP_REQUESTED") return;
    const motor=Number(pending.motor), next=nextBin(motor);
    const checked=await readScreen();
    if(checked.screen!=="DIAGNOSTICS" || checked.pending?.status!=="STOP_REQUESTED" || String(checked.pending.motor)!==String(motor)){
      setMessage("Return to Machine Diagnostics and check that motion has stopped. No new start.");return;
    }
    // Recovery is explicitly authorized for the remaining supervised batch, not just one bin.
    if(!window.confirm(next==null ? "Confirm all moving parts have stopped and no delayed start remains. Finish batch?" : `Confirm all motion stopped, no delayed start remains, ALL remaining slots empty and safe, guards fitted, no customers, physical stop available. Resume supervised automatic batch from bin ${next}? Remain present.`)) return;
    await post("/motor/confirm-stopped",{confirmed:true});
    closeTiming();tracking.current=null;setCurrentMotor(null);setPending(null);setSecurityQuestion("");setSecurityAnswer("");
    recordDone(motor);log(motor,"STOP CONFIRMED","Operator confirmed stationary; captured timing retained.");
    if(next==null){setMessage("Batch finished. All attempted bins saved in server RAM.");return;}
    setSelected(next);setViewBin(null);
    const permit=armBatch();
    const authorizedAt=Date.now(), opened=await openRepeatFor(String(next));
    await continueAuthorizedRepeat(String(next),opened,authorizedAt,permit);
  });
  // One explicitly authorized action: verify, inspect the native screen, then start once.
  // No automatic start on connect, page load, question refresh, or uncertain result.
  const verifyAndRun = async (motor, question, answer, authorizedAt,permit=null) => {
    try {
      if(permit && batchPermit.current!==permit) return;
      const data = await post("/motor/repeat/verify", { question, answer, confirmed: true });
      setPending(data); setSecurityAnswer("");
      log(motor, data.status, data.message); setMessage(data.message);
      if (data.status !== "VERIFY_SUBMITTED" || /uncertain/i.test(data.message || "")) {
        disarmBatch();setMessage("Verification outcome uncertain. Check the machine; no START sent."); return;
      }
      const checked = await readScreen();
      const ready = checked.pending;
      if (checked.screen !== "REPEAT" || ready?.mode !== "REPEAT" || ready.status !== "REPEAT_READY" || ready.ip !== ip.trim() || String(ready.motor) !== motor || !Array.isArray(checked.repeat_cycles) || checked.repeat_cycles.length !== 45 || !checked.repeat_cycles.every((cycle, i) => String(cycle) === String(i + 1))) {
        disarmBatch();setMessage("Native 45-cycle screen not confirmed. No START sent. Check the machine."); return;
      }
      await beginTracking("REPEAT", motor);
      if (!tracking.current || (permit && (batchPermit.current!==permit || !nativeTracker.current?.baselineClean)) || Date.now() - authorizedAt > 60000) {
        disarmBatch();setMessage("Monitoring/baseline unavailable, batch paused, or authorization expired. No START sent."); return;
      }
      setRepeatCounts({ requests: 0, responses: 0 });
      setPending({ ...ready, status: "START_UNCERTAIN" });
      const started = await post("/motor/repeat/run", { confirmed: true });
      setPending(started); log(motor, started.status, started.message); setMessage(started.message);
      if(started.status!=="TRIGGERED") disarmBatch();
    } catch (e) {
      disarmBatch();setSecurityAnswer(""); setSecurityQuestion("");
      setMessage(errorText(e) + " — check the physical machine; no automatic retry.");
      try { await readScreen(); } catch { setScreen("UNKNOWN"); }
    }
  };
  const submitSecurity = () => action(async () => {
    if (!connected || pending?.mode !== "REPEAT" || screen !== "SECURITY_CHECK" || !securityQuestion || !/^-?\d{1,8}$/.test(securityAnswer)) return;
    if (!["AWAITING_VERIFICATION", "UNVERIFIED"].includes(pending.status)) return;
    if (!window.confirm(`On-site operator: authorize one 45-cycle test for bin ${pending.motor}. Confirm empty slot, guards, no customers, stationary machine and physical stop available. Remain present.`)) return;
    await verifyAndRun(String(pending.motor), securityQuestion, securityAnswer, Date.now());
  });
  const runRepeat = () => action(async () => {
    if (!repeatReady) return;
    if (!window.confirm(`On-site operator: confirm empty slot ${pending.motor}, guards in place, no customers, safe clearance, machine stationary and physical stop available. Start native 45-cycle test once?`)) return;
    await beginTracking("REPEAT", pending.motor);
    setRepeatCounts({ requests: 0, responses: 0 });
    setPending(old => ({ ...old, status: "START_UNCERTAIN" }));
    try {
      const data = await post("/motor/repeat/run", { confirmed: true });
      setPending(data); log(data.motor, data.status, data.message); setMessage(data.message);
    } catch (e) { setMessage(errorText(e) + " — check physical machine before retrying."); }
  });
  const stopRepeat = () => action(async () => {
    disarmBatch();
    if (!connected || pending?.mode !== "REPEAT" || screen !== "REPEAT") return;
    closeTiming();
    try {
      const data = await post("/motor/repeat/stop");
      setPending(data); setMessage(data.message); log(data.motor, data.status, data.message);
      try { await readScreen(); } catch { setScreen("UNKNOWN"); }
    } catch (e) { setMessage(errorText(e) + " — use machine-side stop if needed."); }
  });
  // Request STOP once, without an additional confirmation popup. The backend
  // checks the native screen and pending motor. Keep the pending interlock.
  useEffect(() => {
    if (!connected || busy || lock.current || faultStopLatch.current || pending?.mode !== "REPEAT" || pending.status !== "TRIGGERED" || screen !== "REPEAT") return;
    const motor=String(pending.motor), native=nativeTracker.current, session=tracking.current;
    if (!native || native.closed || native.motor!==motor) return;
    const alert=stopAlert(motor, session?.mode==="REPEAT" && String(session.motor)===motor && !session.timingClosed ? timingByMotor[motor]?.rows : [], nativeByMotor[motor]);
    const complete=native.baselineClean && native.terminalFrames>=2 && native.rows.every(r=>r.finished);
    const permit=batchPermit.current;
    const normal=complete && native.rows.every(r=>r.state==="done");
    if(!alert && !complete) return;
    const result=normal ? {cycle:45,reason:"45 native cycle icons finished",source:"Native screen (observed)"} : alert || {cycle:45,reason:"45 native cycle icons finished",source:"Native screen (observed)"};
    faultStopLatch.current=true;
    const next=nextBin(motor);
    setFaultStop({motor,next,...result,completed:normal,status:"REQUESTING"});
    action(async () => {
      closeTiming();
      updateStatus(motor,!normal && alert?"TIMING ALERT":"45 CYCLES OBSERVED");
      log(motor,!normal && alert?"TIMING ALERT":"45 CYCLES OBSERVED",`Cycle ${result.cycle}: ${result.reason} (${result.source}). Automatic STOP/BACK requested.`);
      try {
        const data=await post("/motor/repeat/stop");
        setPending(data);
        const accepted=data.status==="STOP_REQUESTED" && String(data.motor)===motor;
        setFaultStop(old=>({...old,status:accepted?"STOP_REQUESTED":"STOP_UNCERTAIN"}));
        log(motor,data.status,data.message);
        if(accepted){recordDone(motor);if(next!==null)setSelected(next);}
        if(!accepted){disarmBatch();setMessage("STOP outcome uncertain. Use machine-side stop; batch paused.");return;}
        let checked=await readScreen();
        // Allow the native UI to settle, never repeat the STOP tap.
        for(let i=0;checked.screen!=="DIAGNOSTICS" && i<2;i++){
          await new Promise(r=>setTimeout(r,1000));checked=await readScreen();
        }
        if(!normal || !permit || batchPermit.current!==permit || historyRef.current?.failed || checked.screen!=="DIAGNOSTICS"){
          const reason = alert ? `Cycle ${alert.cycle}: ${alert.reason} (${alert.source})` : !normal ? "Native completion or result icons not fully confirmed" : !permit || batchPermit.current!==permit ? "Automatic batch authorization inactive" : historyRef.current?.failed ? "Server history save failed" : `Expected Machine Diagnostics; got ${checked.screen}`;
          disarmBatch();setFaultStop(old=>({...old,pauseReason:reason}));log(motor,"BATCH PAUSED",reason);setMessage(`Bin ${motor}: batch paused — ${reason}. Check machine before continuing.`);return;
        }
        // This endpoint independently checks 45 fresh, matched controller replies, including historical timing alerts.
        const verified=await post("/motor/repeat/finish-normal");
        if(verified.status!=="NATIVE_COMPLETE" || String(verified.motor)!==motor || verified.cycles!==45 || verified.cycle_details?.length!==45){disarmBatch();setMessage("Completion evidence uncertain; batch paused.");return;}
        setPending(null);tracking.current=null;setCurrentMotor(null);setSecurityQuestion("");setSecurityAnswer("");
        const timingAlerts=Array.isArray(verified.timing_alerts)?verified.timing_alerts:[];
        updateStatus(motor,"45 CYCLES COMPLETE");log(motor,"NATIVE COMPLETE",`45 controller responses and native Diagnostics return verified; ${timingAlerts.length} timing-alert cycles. No hardware idle claim.`);
        for(const a of timingAlerts) log(motor,"TIMING ALERT",`Cycle ${a.cycle}: ${a.reasons.join(", ")} · response ${a.duration_seconds.toFixed(3)}s${a.next_seconds==null?"":` · next start ${a.next_seconds.toFixed(3)}s`}`);
        setFaultStop(old=>({...old,status:"NATIVE_COMPLETE"}));
        // Save the final state via the existing RAM history queue before opening another bin.
        const h=historyRef.current;
        if(!h || h.failed){disarmBatch();setMessage("History unavailable; batch paused.");return;}
        const finalTiming={...timingByMotor,[motor]:{rows:verified.cycle_details.map(c=>({start:logMillis(c.request_time),end:logMillis(c.response_time),duration:Math.round(c.duration_seconds*1000),interval:c.next_seconds==null?null:Math.round(c.next_seconds*1000),uncertain:false,source:"HEX",noResponse:false,noNext:false})),note:`45 controller response times recorded; ${timingAlerts.length} timing-alert cycles.`}};
        setTimingByMotor(finalTiming);
        // Yield for React's history effect, then wait for the existing serialized writer.
        await new Promise(r=>setTimeout(r,150));
        for(let i=0;(!h.lastSaved?.batch?.done?.includes(Number(motor)) || h.lastSaved?.statuses?.[motor]!=="45 CYCLES COMPLETE" || h.lastSaved?.timingByMotor?.[motor]?.rows?.length!==45 || h.saving || h.latest) && !h.failed && i<150;i++) await new Promise(r=>setTimeout(r,100));
        if(h.failed || h.saving || h.latest || !h.lastSaved?.batch?.done?.includes(Number(motor)) || h.lastSaved?.statuses?.[motor]!=="45 CYCLES COMPLETE" || h.lastSaved?.timingByMotor?.[motor]?.rows?.length!==45 || historyRef.current!==h || batchPermit.current!==permit){disarmBatch();setMessage("Batch paused before next bin (history or authorization unavailable).");return;}
        if(next===null){disarmBatch();setMessage("Batch finished. All bins recorded in server RAM.");return;}
        setSelected(next);setViewBin(null);setMessage(`Bin ${motor} complete. Opening bin ${next} automatically…`);
        const authorizedAt=Date.now();const opened=await openRepeatFor(String(next));
        await continueAuthorizedRepeat(String(next),opened,authorizedAt,permit);
      } catch(e) {
        disarmBatch();setFaultStop(old=>({...old,status:old?.status==="STOP_REQUESTED"||old?.status==="NATIVE_COMPLETE"?old.status:"STOP_UNCERTAIN",pauseReason:errorText(e)}));
        setMessage("Batch paused: "+errorText(e)+". Check native screen and machine before continuing. No automatic retry.");
        log(motor,"BATCH PAUSED",errorText(e));
      }
    });
  }, [connected,busy,pending,screen,timingByMotor,nativeByMotor]);
  const finish = () => action(async () => {
    disarmBatch();
    if (!pending || !window.confirm("On-site operator: confirm any native security prompt is dismissed, all moving parts have completely stopped, no test remains active and no delayed start is pending.")) return;
    await post("/motor/confirm-stopped", { confirmed: true });
    closeTiming();
    tracking.current = null;
    setCurrentMotor(null);
    setTrackingNote("Test session closed. Live activity retained; physical results not recorded.");
    setStatuses(old => Object.fromEntries(Object.entries(old).map(([motor, status]) =>
      [motor, ["RUNNING", "RUNNING?", "TESTING", "TRIGGERED", "AWAITING_VERIFICATION", "VERIFICATION_REPORTED", "VERIFY_SUBMITTED", "REPEAT_READY", "START_UNCERTAIN"].includes(status) ? "UNVERIFIED" : status]
    )));
    log(pending.motor, "STOPPED", "Operator confirmed test stopped; no physical result recorded.");
    setPending(null); setSecurityQuestion(""); setSecurityAnswer(""); setMessage("Test session closed. Results retained in server RAM.");
    try { await readScreen(); } catch { setScreen("UNKNOWN"); }
  });

  useEffect(() => {
    if (!connected || (!monitoring && !pending)) return;
    let active = true, timer;
    const poll = async () => {
      try {
        const session = tracking.current;
        const pollStarted = performance.now();
        const list = await readEvents();
        if (active) {
          setEvents(list); setMonitorError("");
          processEvents(session, list, pollStarted);
        }
      } catch (e) { if (active) setMonitorError(errorText(e)); }
      finally { if (active) timer = setTimeout(poll, 1000); }
    };
    poll(); return () => { active = false; clearTimeout(timer); };
  }, [connected, monitoring, ip, !!pending]);
  const responses = Object.values(statuses).filter(s => s === "RESPONSE" || s === "RESPONSE?").length;
  const observed = Object.keys(statuses).filter(m => statuses[m] !== "PENDING").length;
  return <div className="dashboard">
    <header><h1>Vending Motor Batch Testing</h1><p>45 bins · 45 native cycles per bin · Local Wi-Fi</p></header>
    <section className="panel connection-panel"><h2>Machine Connection Settings</h2>
      <p className="muted">Run the Python backend on this laptop and connect it to the same trusted Wi-Fi as the vending machine. Allow local network access when your browser asks.</p>
      <div className="settings-fields">
        <label>Vending machine IPv4 address<input value={ip} placeholder="e.g. 192.168.1.105" disabled={connected || busy || !!pending} onChange={e => setIp(e.target.value)} autoComplete="off" /></label>
        <label>ADB port<input value="5555" readOnly aria-label="ADB port (fixed by existing machine service)" /></label>
        <label>Local backend access key<input type="password" value={accessKey} placeholder="Copy the key from your backend terminal" disabled={connected || busy || !!pending} onChange={e => setAccessKey(e.target.value)} autoComplete="off" /></label>
      </div>
      <p className="muted">Backend: http://127.0.0.1:8000 · The access key is kept in this tab only.</p>
      <label className="onsite-check"><input type="checkbox" checked={onSite} disabled={connected || busy || !!pending} onChange={e => setOnSite(e.target.checked)} /> I am on-site and this is an authorized maintenance machine on the trusted local network.</label>
      <div className="connection">
        <button onClick={connect} disabled={connected || busy || !!pending || !ip.trim() || !accessKey.trim() || !onSite}>Save &amp; Connect</button>
        <button className="secondary" onClick={disconnect} disabled={!connected || busy || !!pending}>Disconnect</button>
        <button className="secondary" onClick={checkScreen} disabled={!connected || busy}>Check Screen</button>
      </div>
      <p style={{ color: connected ? "#4ade80" : "#f87171" }}>{connected ? "● ADB Connected" : "● Disconnected"} · Screen: {screen}</p>
      {details && connected && <div className="machine-details"><p>IP: {details.ip} · Model: {details.model} · Android: {details.android_version}</p><p>Manufacturer: {details.manufacturer}</p>{(details.serial_ports || []).map(port => <span className="serial-port" key={port}>{port}</span>)}</div>}
      {message && <p className="message" role="status">{message}</p>}
      {pending && <div className="warning">Pending {pending.mode} test: {pending.motor} · {pending.status}. Normal batch transition requires matching controller and native completion evidence.</div>}
    </section>
    <div className="stats">{[["Total Bins", MOTORS.length], ["Bins with STOP requested", batch?.done?.length||0], ["Bins with timing alerts", MOTORS.filter(m=>timingSummary(m)>=2).length], ["Selected / next bin", selected]].map(([name, value]) => <div className="stat" key={name}><h3>{name}</h3><h2>{value}</h2></div>)}</div>
    <section className="panel"><h2>Motor Testing</h2>
    <p className="muted">Slots with response: {responses} / {MOTORS.length} {currentMotor !== null ? ` · Last active slot: ${currentMotor}` : ""}</p>
    {trackingNote && <p className="muted">{trackingNote}</p>}
    <div className="batch-queue"><label>Starting bin <select value={selected} disabled={busy||!!pending} onChange={e=>selectMotor(Number(e.target.value))}>{MOTORS.map(m=><option key={m} value={m}>{m}</option>)}</select></label><span>{batch ? `${batch.done.length}/45 bins recorded in this batch` : "Select one starting bin; queue covers all 45 once."}</span><button className="secondary" onClick={exportHistory}>Export session JSON</button></div>
    <p className="muted" role="status">{historyNotice||"History is saved in backend RAM until server restart."}</p>
    <div className="motor-grid">
      {MOTORS.map(motor => <button key={motor} disabled={busy} style={{ ...liveStyle(statuses[motor]), ...(timingSummary(motor) === 3 ? { borderColor: "#ef4444", background: "#450a0a", color: "#f87171" } : timingSummary(motor) === 2 ? { borderColor: "#eab308", background: "#422e08", color: "#facc15" } : {}), opacity: 1 }} onClick={() => pending ? setViewBin(motor) : selectMotor(motor)} className={`motor ${selected === motor ? "selected" : ""} `}><strong>{motor}</strong><small>{({ "RESPONSE": "Response · verify", "RESPONSE?": "Response? · verify", "RUNNING?": "Running? · inferred", "RUNNING": "Running (request)", "PENDING": "Pending", "TRIGGERED": "Triggered · verify", "AWAITING_VERIFICATION": "Security check pending", "VERIFICATION_REPORTED": "Verification reported" })[statuses[motor]] || statuses[motor] || "Not Tested"}</small>{timingSummary(motor) >= 2 && <small>{timingSummary(motor) === 3 ? "● Timing alert" : "● Fast / missed timing"}</small>}</button>)}
    </div><div className="test-controls">
      <div className="mode-panel repeat-panel">
        <h3>Bin + Motor Multiple Time Vend Test</h3>
        <p>Selected slot: <strong>{pending?.mode === "REPEAT" ? pending.motor : selected}</strong> · Expected native cycles: 45</p>
        <p className="muted">Batch visits all 45 bins once, beginning with your selection (wraps after 609 if needed). Completed tests advance automatically after 45 fresh controller replies, native completion icons and Diagnostics return, even with historical timing warnings. Active faults or uncertain completion pause the batch. Remain on site; this is not a hardware idle sensor.</p>
        <div className="actions"><button className="stop-btn" disabled={!batchArmed} onClick={()=>{disarmBatch();setMessage("Automatic next-bin start disabled. Use STOP/BACK to stop the current test.");}}>Pause Automatic Next Bin</button><span>{batchArmed?"Automatic sequence enabled":"Automatic sequence paused"}</span></div>
        {faultStop && <div className={faultStop.completed?"batch-complete":"timing-stop-alert"} role="status"><strong>Bin {faultStop.motor} · {faultStop.reason}</strong><span>{faultStop.status==="REQUESTING"?"Sending STOP/BACK…":faultStop.status==="STOP_REQUESTED"?"STOP/BACK requested — checking completion":faultStop.status==="NATIVE_COMPLETE"?"Native completion verified":"STOP uncertain — use machine-side stop"}</span>{faultStop.next!==null && <span>Next bin: {faultStop.next}</span>}{faultStop.pauseReason && <span>Pause reason: {faultStop.pauseReason}</span>}</div>}
        {pending?.mode==="REPEAT" && pending.status==="STOP_REQUESTED" && !batchArmed && <div className="warning"><p>On-site operator: click only after physically checking that all motion has stopped, no delayed start or active test remains, the next slot is empty and safe, and you will remain present.</p><button className="live-test-btn" disabled={busy||screen!=="DIAGNOSTICS"} onClick={nextRepeatBin}>{nextBin(pending.motor)==null?"Confirm stopped & finish batch":`Confirm stopped & resume batch at bin ${nextBin(pending.motor)}`}</button></div>}
        <button className="live-test-btn" disabled={!connected || !historyReady || busy || !!pending || screen !== "DIAGNOSTICS"} onClick={startRepeat}>Start Batch — {selected}</button>
        {!pending && batch && batch.done.length<45 && <p className="muted">Existing queue retained. Continue with the selected next bin.</p>}
        <div className="security-box">
          <h4>Native Maths Security Check</h4>
          {pending?.mode === "REPEAT" ? <>
            <p><strong>{screen === "REPEAT" ? "Native 45-cycle screen open" : pending.status === "VERIFY_SUBMITTED" ? "Answer submitted — check native acceptance" : pending.status}</strong></p>
            {securityQuestion && <p className="security-question">{securityQuestion}</p>}
            {screen === "SECURITY_CHECK" && securityQuestion && ["AWAITING_VERIFICATION", "UNVERIFIED"].includes(pending.status) && <div className="security-form">
              <label htmlFor="security-answer">Review answer</label>
              <input id="security-answer" inputMode="numeric" autoComplete="off" maxLength={9} value={securityAnswer} onChange={e => setSecurityAnswer(e.target.value)} disabled={busy} placeholder="Type answer if needed" />
              <button className="live-test-btn" onClick={submitSecurity} disabled={busy || !/^-?\d{1,8}$/.test(securityAnswer)}>VERIFY &amp; START 45-CYCLE TEST</button>
            </div>}
            <div className="actions"><button className="secondary" onClick={checkScreen} disabled={busy}>Refresh Question</button>
            </div>
            <p>For authorized repeat starts, supported maths questions are submitted locally after the initial operator confirmation. Manual entry remains available if automatic handling is unavailable. START requires initial batch authorization or manual safety confirmation and a verified native 45-cycle screen. Other formats need manual entry. No automatic retry.</p>
          </> : <p>Start Batch after selecting a bin. Existing native verification and start controls remain in place.</p>}
        </div>
        {pending?.mode === "REPEAT" && <div className="repeat-native">
          <div className="actions"><button className="live-test-btn" disabled={busy || !repeatReady} onClick={runRepeat}>START 45-CYCLE TEST</button><button className="stop-btn" disabled={busy || screen !== "REPEAT" || pending.status==="STOP_REQUESTED" || pending.status==="STOP_UNCERTAIN"} onClick={stopRepeat}>STOP / BACK</button><button className="secondary" disabled={busy} onClick={checkScreen}>Refresh Native Screen</button></div>
          <p>Native screen — selected motor {pending.motor}, cycles 1–45. Actual result icons appear in the live image below. Screen may lag; use the machine for safety decisions.</p>
          {previewActive && (preview ? <img className="repeat-preview" src={preview} onLoad={e=>setPreviewSize([e.currentTarget.naturalWidth,e.currentTarget.naturalHeight])} alt="Live native machine screen showing cycle result icons" /> : <p>{previewError || "Loading native screen…"}</p>)}
          {previewError && <p className="warning">{previewError}</p>}

        </div>}
        <div className="repeat-native" style={{ marginTop: 12 }}>
          <div className="actions"><h4>Cycle Timing — Bin {timingMotor}</h4><button className="secondary" onClick={()=>setViewBin(null)}>Show active / latest bin</button></div>
          <p className="muted">Response &lt;2s: yellow · 2–4s: normal · &gt;4s or next start &gt;7s: red. Native icon timing is approximate; next start is start-to-start.</p>
          <div className="repeat-stats">
            <div><small>Timed cycles</small><strong>{timing.rows.filter(r => r?.duration != null).length}/45</strong></div>
            <div><small>Fast warnings</small><strong style={{color:"#facc15"}}>{timing.rows.filter(r => timingStatus(r).severity === 2).length}</strong></div>
            <div><small>Delay alerts</small><strong style={{color:"#f87171"}}>{timing.rows.filter(r => timingStatus(r).severity === 3).length}</strong></div>
          </div>
          {timing.note && <p className="warning">{timing.note}</p>}
          <p className="muted">Repeat address is learned from fresh 02 00 frames in the verified native session.</p>
          <div className="timing-card-grid">{Array.from({length:45}, (_,i) => {
            const row=timing.rows[i], view=cycleDisplay(row);
            return <div key={i} className={`timing-card timing-card--${view.kind}`} title={view.detail + (row?.source==="screen"?" · approximate screen timing":"")}>
              <strong className="timing-card-number">#{i+1}</strong>
              <span className="timing-card-icon"><CycleIcon kind={view.kind}/></span>
              <strong className="timing-card-value">{view.value}</strong>
              <span className="timing-card-label">{view.label}</span>
            </div>;
          })}</div>
          <p className="muted">~ = approximate screen timing. ≥ = observed lower bound. Native result icons remain in the full live preview. Missed timing is a yellow suspected-fast warning, not a confirmed motor fault. Red observed timing alerts request STOP/BACK once; yellow warnings and uncertain midpoint estimates do not stop the test. Completed bins advance even with historical timing alerts, only with full matching controller evidence and Diagnostics return. Active faults and uncertain completion pause.</p>
          {new Set([...Object.keys(timingByMotor),...Object.keys(nativeByMotor)]).size > 1 && <div className="table-container"><table><thead><tr><th>Bin</th><th>Timed</th><th>Fast</th><th>Delay</th></tr></thead><tbody>{[...new Set([...Object.keys(timingByMotor),...Object.keys(nativeByMotor)])].map(motor => [motor,showTiming(motor)]).map(([motor, data]) => <tr key={motor}><td>{motor}</td><td>{data.rows.filter(r=>r?.duration!=null).length}/45</td><td style={{color:"#facc15"}}>{data.rows.filter(r=>timingStatus(r).severity===2).length}</td><td style={{color:"#f87171"}}>{data.rows.filter(r=>timingStatus(r).severity===3).length}</td></tr>)}</tbody></table></div>}
        </div>
        <div className="repeat-stats">
          <div><small>Requests observed</small><strong>{repeatCounts.requests}</strong></div>
          <div><small>Responses paired (controller)</small><strong>{repeatCounts.responses}</strong></div>
          <div><small>Expected cycles</small><strong>45</strong></div>
        </div>
        <progress aria-label="Observed response progress (not physical rotations)" value={Math.min(repeatCounts.responses, 45)} max={45} />
        <p className="muted">Controller timings are not physical rotation measurements. STOP/BACK is not an emergency stop. Remain on site with the approved machine-side stop available.</p>
      </div>
    </div>
    {pending && !busy && <div className="warning"><p>Verify at the machine: no motion and no active test.</p><div className="actions"><button className="secondary" onClick={finish}>Confirm Test Stopped</button></div></div>}
    <p className="muted">Cycle timings and native icon observations are diagnostic estimates, not a physical rotation measurement. No automatic retry of a fault or uncertain run. Supervised batch only.</p></section>
    <section className="monitor-panel"><div className="monitor-header"><h2>Live Motor Activity</h2><button disabled={!connected || !!pending} onClick={() => setMonitoring(v => !v)}>{monitoring ? "Stop Monitoring" : "Start Monitoring"}</button></div><p className={monitoring ? "live-status" : "muted"}>{monitoring ? "● Monitoring enabled" : "○ Monitoring stopped"} · Recent events: {events.length}</p>{monitorError && <p className="warning">{monitorError}</p>}<div className="monitor-table"><table><thead><tr><th>Time</th><th>Type</th><th>HEX Data</th><th>Checksum</th></tr></thead><tbody>{[...events].reverse().map((e, i) => <tr key={i}><td>{e.time}</td><td className={e.type === "REQUEST" ? "request-text" : "response-text"}>{e.type}</td><td>{e.hex}</td><td>{e.checksum_valid ? "Valid" : "Invalid"}</td></tr>)}{!events.length && <tr><td colSpan={4}>No motor activity captured</td></tr>}</tbody></table></div></section>
    <section className="panel"><h2>Read-only controller diagnostics</h2><p className="muted">Recent controller frames, including commands outside the known single-test protocol. Not counted as cycles until verified.</p><div className="table-container"><table><thead><tr><th>Time</th><th>Type</th><th>HEX</th></tr></thead><tbody>{diagnosticEvents.slice(-30).reverse().map((e,i)=><tr key={i}><td>{e.time}</td><td>{e.type}</td><td>{e.hex}</td></tr>)}</tbody></table></div>{!diagnosticEvents.length && <p>No diagnostic frames returned. Install updated motor_monitor.py and check connection.</p>}</section>
    <section className="panel"><h2>Motor Testing History</h2><div className="table-container"><table><thead><tr><th>Time</th><th>Motor</th><th>Status</th><th>Details</th></tr></thead><tbody>{logs.map((l, i) => <tr key={i}><td>{l.time}</td><td>{l.motor}</td><td>{l.status}</td><td>{l.detail}</td></tr>)}{!logs.length && <tr><td colSpan={4}>No testing history</td></tr>}</tbody></table></div><p className="muted">Latest per-bin timing and event history are saved in the local server RAM. Browser reload does not clear saved results; server restart does. Export JSON before restarting if needed.</p></section>
  </div>;
}
