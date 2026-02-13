// dataTypesHelper.js
'use strict';

/* ============================================================
   dataTypesHelper.js — Utilidades AUTOSUFICIENTES usadas por
   repoInsertLite.js (fechas/horas + números + formatos).
   No importa desde otros módulos del proyecto.
   ============================================================ */

/* ------------------------- Constantes y helpers ------------------------- */
const DAY_MS = 24 * 60 * 60 * 1000;
const TWO_DIGIT_YEAR_PIVOT = 50; // 00–49 => 2000–2049, 50–99 => 1950–1999

// Rango razonable para fechas
const DATE_MIN_YEAR = 1990;
const DATE_MAX_YEAR = 2300;
const DATE_MIN_UTC  = Date.UTC(DATE_MIN_YEAR, 0, 1);
const DATE_MAX_UTC  = Date.UTC(DATE_MAX_YEAR, 11, 31, 23, 59, 59, 999);
function isReasonableDateUTC(d) {
  if (!(d instanceof Date) || isNaN(d)) return false;
  const t = d.getTime();
  return t >= DATE_MIN_UTC && t <= DATE_MAX_UTC;
}

const _pad2 = n => String(n).padStart(2, '0');

function _fmtDateTimeUTC(d) {
  const y  = d.getUTCFullYear();
  const m  = _pad2(d.getUTCMonth() + 1);
  const da = _pad2(d.getUTCDate());
  const hh = _pad2(d.getUTCHours());
  const mm = _pad2(d.getUTCMinutes());
  const ss = _pad2(d.getUTCSeconds());
  return `${y}-${m}-${da} ${hh}:${mm}:${ss}`;
}
function _fmtDateUTC(d) {
  const y  = d.getUTCFullYear();
  const m  = _pad2(d.getUTCMonth() + 1);
  const da = _pad2(d.getUTCDate());
  return `${y}-${m}-${da}`;
}
function _fmtTimeUTC(d) {
  const hh = _pad2(d.getUTCHours());
  const mm = _pad2(d.getUTCMinutes());
  const ss = _pad2(d.getUTCSeconds());
  return `${hh}:${mm}:${ss}`;
}

/* ---------------------- Excel serial (1900 / 1904) ---------------------- */
function excelSerialToDateUTC(n, opts = {}) {
  const use1904 = !!opts.excel1904;
  const base = use1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const ms   = Math.round(n * DAY_MS);
  return new Date(base + ms);
}

/* ------------------- Meses por nombre (ENG/ESP abreviado) --------------- */
const _MONTH_TXT = {
  JAN:0, FEB:1, MAR:2, APR:3, MAY:4, JUN:5, JUL:6, AUG:7, SEP:8, OCT:9, NOV:10, DEC:11,
  ENE:0, FEBR:1, MARZ:2, ABR:3, MAYO:4, JUN:5, JUL:6, AGO:7, SEPT:8, OCT:9, NOV:10, DIC:11
};
const _isMonthName = s => _MONTH_TXT.hasOwnProperty(String(s||'').slice(0,3).toUpperCase());
const _monthFromName = s => {
  const k3 = String(s||'').slice(0,3).toUpperCase();
  return _MONTH_TXT.hasOwnProperty(k3) ? _MONTH_TXT[k3] : null;
};

/* ---------------------------- validadores fecha ------------------------- */
function _expandYY(yy, pivot = TWO_DIGIT_YEAR_PIVOT) {
  if (yy >= 0 && yy <= 99) return yy >= pivot ? (1900 + yy) : (2000 + yy);
  return yy;
}
function _daysInMonth(y, m1) { return new Date(Date.UTC(y, m1, 0)).getUTCDate(); }
function _validY(y){ return y >= DATE_MIN_YEAR && y <= DATE_MAX_YEAR; }
function _validM(m){ return m >= 1 && m <= 12; }
function _validD(d){ return d >= 1 && d <= 31; }

/* ----------------------------- parseo de tiempo ------------------------- */
const _AMPM_RX = /\s*(AM|PM|A\.?M\.?|P\.?M\.?)\s*$/i;
function _parseTimeParts(txt) {
  const s = String(txt || '').trim();
  const ampmM = s.match(_AMPM_RX);
  const ampm  = ampmM ? ampmM[1].toUpperCase().replace(/\./g,'') : null;
  const core  = ampm ? s.replace(_AMPM_RX, '').trim() : s;

  const m = core.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;

  let hh = +m[1], mi = +m[2], ss = +(m[3] || 0);

  if (ampm) {
    if (hh === 12) hh = 0;
    if (ampm.startsWith('P')) hh += 12;
  }

  if (hh === 24 && mi === 0 && ss === 0) { hh = 0; } // 24:00 → 00:00

  if (!(hh >= 0 && hh <= 23) || !(mi >= 0 && mi <= 59) || !(ss >= 0 && ss <= 59)) {
    return null;
  }
  return { hh, mi, ss };
}

/* ------------------------ normalización numérica básica ------------------ */
function _toNumberLocaleAware(s) {
  if (typeof s !== 'string') return Number(s);
  const raw = s.trim();
  if (!raw) return NaN;
  const hasDot = raw.includes('.');
  const hasCom = raw.includes(',');

  let norm = raw;
  if (hasDot && hasCom) {
    norm = norm.replace(/\./g, '').replace(',', '.');       // 1.234,56 -> 1234.56
  } else if (hasCom && !hasDot) {
    norm = norm.replace(/,/g, '.');                          // 12,5 -> 12.5
  } else {
    // quitar espacios entre dígitos: 1 234 -> 1234   (sin lookbehind)
    norm = norm.replace(/(\d)\s+(?=\d)/g, '$1');
  }
  return Number(norm);
}

/* ------------------- parseadores de fechas/horas ------------------------ */
function parseFlexibleDate(val, opts = {}) {
  if (val == null || val === '') return null;
  const { order = null, excel1904 = false, yyPivot = TWO_DIGIT_YEAR_PIVOT } = opts;

  if (val instanceof Date && !isNaN(val)) return val;

  // numérico o string-numérico → Excel serial / epoch / fracción de día
  if (typeof val === 'number' || (typeof val === 'string' && /^[\s\d.,+-]+$/.test(val))) {
    const num = typeof val === 'number' ? val : _toNumberLocaleAware(val);
    if (Number.isFinite(num)) {
      if (num > 20000 && num < 80000) return excelSerialToDateUTC(num, { excel1904 }); // Excel serial
      if (num > 1e11 && num < 1e14)   return new Date(num);                              // epoch ms
      if (num > 1e9  && num < 1e11)   return new Date(num * 1000);                      // epoch s
      if (num >= 0 && num < 1)        return new Date(Date.UTC(1970,0,1) + Math.round(num * DAY_MS)); // fracción día
    }
  }

  const s0 = String(val).trim();
  if (!s0) return null;

  if (order) {
    const d = parseAmbiguousWithOrder(s0, order, yyPivot, { excel1904 });
    if (d) return d;
  }

  // ISO con T (con/sin zona)
  if (/^\d{4}-\d{2}-\d{2}T/.test(s0)) {
    const d = new Date(s0);
    return isNaN(d) ? null : d;
  }

  // YYYYMMDD[ HHMM[SS]]
  let m = s0.match(/^(\d{4})(\d{2})(\d{2})(?:[ T]?(\d{2})(\d{2})(?:(\d{2}))?)?$/);
  if (m) {
    const Y=+m[1], Mo=+m[2], D=+m[3];
    const hh=+(m[4]||0), mi=+(m[5]||0), ss=+(m[6]||0);
    if (_validY(Y) && _validM(Mo) && _validD(D) && D <= _daysInMonth(Y, Mo)) {
      return new Date(Date.UTC(Y, Mo-1, D, hh, mi, ss));
    }
  }

  // YYYY-MM-DD[ ...]
  m = s0.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)\s*)?))?$/i);
  if (m) {
    const [ , Y, Mo, D, tpart] = m;
    if (tpart) {
      const tp = _parseTimeParts(tpart);
      if (tp) return new Date(Date.UTC(+Y, +Mo - 1, +D, tp.hh, tp.mi, tp.ss));
    }
    return new Date(Date.UTC(+Y, +Mo - 1, +D, 0, 0, 0));
  }

  // YYYY/MM/DD[ ...]
  m = s0.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)\s*)?))?$/i);
  if (m) {
    const [ , Y, Mo, D, tpart] = m;
    if (tpart) {
      const tp = _parseTimeParts(tpart);
      if (tp) return new Date(Date.UTC(+Y, +Mo - 1, +D, tp.hh, tp.mi, tp.ss));
    }
    return new Date(Date.UTC(+Y, +Mo - 1, +D, 0, 0, 0));
  }

  // YYYY.MM.DD[ ...]
  m = s0.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)\s*)?))?$/i);
  if (m) {
    const [ , Y, Mo, D, tpart] = m;
    if (tpart) {
      const tp = _parseTimeParts(tpart);
      if (tp) return new Date(Date.UTC(+Y, +Mo - 1, +D, tp.hh, tp.mi, tp.ss));
    }
    return new Date(Date.UTC(+Y, +Mo - 1, +D, 0, 0, 0));
  }

  // DMY / MDY ambiguos y variantes
  const tryDayMonthYear = (datePart, sep, tpart) => {
    const mm = datePart.match(new RegExp(`^(\\d{1,2})\\${sep}(\\d{1,2})\\${sep}(\\d{2,4})$`));
    if (!mm) return null;
    const d = +mm[1], mo = +mm[2], yRaw = +mm[3];
    const Y = _expandYY(yRaw, yyPivot);
    const tp = tpart ? _parseTimeParts(tpart) : null;

    if (_validD(d) && _validM(mo) && _validY(Y) && d <= _daysInMonth(Y, mo)) {
      return new Date(Date.UTC(Y, mo - 1, d, tp ? tp.hh : 0, tp ? tp.mi : 0, tp ? tp.ss : 0));
    }
    if (_validM(d) && _validD(mo) && _validY(Y) && mo <= _daysInMonth(Y, d)) {
      return new Date(Date.UTC(Y, d - 1, mo, tp ? tp.hh : 0, tp ? tp.mi : 0, tp ? tp.ss : 0));
    }
    return null;
  };

  if (/^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(s0)) {
    const [datePart, timePart=''] = s0.split(/[ T]/);
    const d = tryDayMonthYear(datePart, '/', timePart);
    if (d) return d;
  }
  if (/^\d{1,2}-\d{1,2}-\d{2,4}/.test(s0)) {
    const [datePart, timePart=''] = s0.split(/[ T]/);
    const d = tryDayMonthYear(datePart, '-', timePart);
    if (d) return d;
  }
  if (/^\d{1,2}\.\d{1,2}\.\d{2,4}/.test(s0)) {
    const [datePart, timePart=''] = s0.split(/[ T]/);
    const d = tryDayMonthYear(datePart, '\\.', timePart);
    if (d) return d;
  }

  // DD-MMM-YYYY / YY con hora opcional
  let m2 = s0.match(/^(\d{1,2})-([A-Za-z]{3,})-(\d{2,4})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)\s*)?))?$/i);
  if (m2) {
    let [, d, mon, y, tpart] = m2;
    const mmn = _monthFromName(mon);
    const Y  = _expandYY(Number(y), yyPivot);
    const tp = tpart ? _parseTimeParts(tpart) : null;
    if (mmn != null && _validY(Y) && _validD(+d) && (+d) <= _daysInMonth(Y, mmn+1)) {
      return new Date(Date.UTC(Y, mmn, +d, tp ? tp.hh : 0, tp ? tp.mi : 0, tp ? tp.ss : 0));
    }
  }

  // Solo tiempo → 1970-01-01
  const tpOnly = _parseTimeParts(s0);
  if (tpOnly) return new Date(Date.UTC(1970,0,1, tpOnly.hh, tpOnly.mi, tpOnly.ss));

  const d = new Date(s0);
  return isNaN(d) ? null : d;
}

function parseAmbiguousWithOrder(s, order='DMY', yyPivot=TWO_DIGIT_YEAR_PIVOT, opts = {}) {
  if (s == null) return null;
  if (typeof s === 'number' && isFinite(s)) return parseFlexibleDate(s, opts);
  const txt = String(s).trim();
  if (!txt) return null;

  const rawSep = opts.sep || null;
  const esc = (ch) => ch === '.' ? '\\.' : ch === '-' ? '\\-' : ch === '/' ? '/' : '[\\/\\-.]';
  const SEP = esc(rawSep || '');

  const rx = new RegExp(
    `^(\\d{1,4}|[A-Za-z]{3,})${SEP}(\\d{1,2}|[A-Za-z]{3,})${SEP}(\\d{1,4})(?:[ T](\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*(?:AM|PM|A\\.?M\\.?|P\\.?M\\.?)\\s*)?))?$`,
    'i'
  );
  const m = txt.match(rx);
  if (!m) return null;

  let [ , a, b, c, tpart] = m;
  const tp = tpart ? _parseTimeParts(tpart) : { hh:0, mi:0, ss:0 };

  const token = (t) => _isMonthName(t)
    ? { kind:'MNAME', v:_monthFromName(t)+1 }
    : { kind:'NUM', v:Number(t) };

  const tok = [a,b,c].map(token);

  let d, M, Y;
  if (order === 'YMD') {
    const y = tok[0].kind === 'NUM' ? _expandYY(tok[0].v, yyPivot) : NaN;
    const m2= tok[1].v;
    const dd= tok[2].v;
    Y=y; M=m2; d=dd;
  } else if (order === 'DMY') {
    const dd= tok[0].v;
    const m2= tok[1].v;
    const y = tok[2].kind === 'NUM' ? _expandYY(tok[2].v, yyPivot) : NaN;
    d=dd; M=m2; Y=y;
  } else { // MDY
    const m2= tok[0].v;
    const dd= tok[1].v;
    const y = tok[2].kind === 'NUM' ? _expandYY(tok[2].v, yyPivot) : NaN;
    M=m2; d=dd; Y=y;
  }

  if (!_validY(Y) || !_validM(M) || !_validD(d) || d > _daysInMonth(Y, M)) return null;
  const dt = new Date(Date.UTC(Y, M-1, d, tp.hh, tp.mi, tp.ss));
  return isNaN(dt) ? null : dt;
}

/* ---------------------- inferencia de orden (DMY/MDY/YMD) ---------------- */
function inferDateOrder(samples = [], opts = {}) {
  const prefer  = opts.prefer || 'DMY';
  const maxScan = opts.maxScan || 5000;
  const yyPivot = opts.yyPivot ?? TWO_DIGIT_YEAR_PIVOT;

  const fits = { MDY:0, DMY:0, YMD:0 };
  const daysOk = { MDY:0, DMY:0, YMD:0 };
  const decisive = { MDY:0, DMY:0, YMD:0 };

  const norm = (s) => {
    const m = String(s||'').trim()
      .match(/^(\d{1,4}|[A-Za-z]{3,})[\/\-.](\d{1,2}|[A-Za-z]{3,})[\/\-.](\d{1,4})(?:\s+|$)/);
    if (!m) return null;
    return { a:m[1], b:m[2], c:m[3] };
  };
  const expandYear = (y) => _expandYY(Number(y), yyPivot);
  const monthFrom = (t) => _isMonthName(t) ? (_monthFromName(t)+1) : Number(t);

  const chkMDY = (a,b,c) => {
    const M = monthFrom(a);
    const D = Number(b);
    const Y = expandYear(c);
    if (!_validM(M) || !_validD(D) || !_validY(Y)) return { fit:false, ok:false };
    return { fit:true, ok: D <= _daysInMonth(Y, M) };
  };
  const chkDMY = (a,b,c) => {
    const D = Number(a);
    const M = monthFrom(b);
    const Y = expandYear(c);
    if (!_validM(M) || !_validD(D) || !_validY(Y)) return { fit:false, ok:false };
    return { fit:true, ok: D <= _daysInMonth(Y, M) };
  };
  const chkYMD = (a,b,c) => {
    const Y = expandYear(a);
    const M = monthFrom(b);
    const D = Number(c);
    if (!_validM(M) || !_validD(D) || !_validY(Y)) return { fit:false, ok:false };
    return { fit:true, ok: D <= _daysInMonth(Y, M) };
  };

  let scanned = 0;
  for (const s of samples) {
    if (scanned >= maxScan) break;
    const tok = norm(s);
    if (!tok) continue;

    const mdy = chkMDY(tok.a, tok.b, tok.c);
    const dmy = chkDMY(tok.a, tok.b, tok.c);
    const ymd = chkYMD(tok.a, tok.b, tok.c);

    if (mdy.fit) { fits.MDY++; if (mdy.ok) daysOk.MDY++; }
    if (dmy.fit) { fits.DMY++; if (dmy.ok) daysOk.DMY++; }
    if (ymd.fit) { fits.YMD++; if (ymd.ok) daysOk.YMD++; }

    const fitOrders = ['MDY','DMY','YMD'].filter(k => ({MDY:mdy,DMY:dmy,YMD:ymd}[k].fit));
    if (fitOrders.length === 1) decisive[fitOrders[0]]++;
    scanned++;
  }

  if (decisive.MDY > 0 && decisive.DMY === 0) {
    return { order:'MDY', confidence: 0.7 + decisive.MDY / Math.max(1, scanned) };
  }
  if (decisive.DMY > 0 && decisive.MDY === 0) {
    return { order:'DMY', confidence: 0.7 + decisive.DMY / Math.max(1, scanned) };
  }

  const score = {
    MDY: 4*daysOk.MDY + 2*fits.MDY,
    DMY: 4*daysOk.DMY + 2*fits.DMY,
    YMD: 4*daysOk.YMD + 2*fits.YMD
  };
  let order = prefer;
  ['MDY','DMY','YMD'].forEach(k => { if (score[k] > score[order]) order = k; });

  const totalScore = score.MDY + score.DMY + score.YMD || 1;
  const confidence = Math.max(0, Math.min(1, 0.5*(score[order]/totalScore) + 0.5*((fits[order]||0)/Math.max(1, scanned))));
  return { order, confidence };
}

/* ---------------------- Parsers estrictos para clasificar ---------------- */
function _hasYMDInText(s) {
  const txt = String(s || '').trim();
  return (
    /^\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}$/.test(txt) ||
    /^\d{1,2}[\/\-.]\d{1,2}\d{0,1}[\/\-.]\d{2,4}$/.test(txt) ||
    /^\d{1,2}-[A-Za-z]{3,}-\d{2,4}$/.test(txt) ||
    /^\d{4}-\d{2}-\d{2}T/.test(txt) ||
    /^\d{8}$/.test(txt)
  );
}

function parseTimeStrict(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (/[\/\-.]/.test(s)) return null;
  const tp = _parseTimeParts(s);
  if (!tp) return null;
  return new Date(Date.UTC(1970, 0, 1, tp.hh, tp.mi, tp.ss));
}

function parseDateStrict(text, opts = {}) {
  const s = String(text || '').trim();
  if (!s) return null;

  if (/\d{1,2}:\d{2}/.test(s)) {
    const dIso = parseFlexibleDate(s, opts);
    if (dIso && !isNaN(dIso)) {
      const hh = dIso.getUTCHours(), mm = dIso.getUTCMinutes(), ss = dIso.getUTCSeconds();
      if (hh === 0 && mm === 0 && ss === 0) {
        const only = new Date(Date.UTC(dIso.getUTCFullYear(), dIso.getUTCMonth(), dIso.getUTCDate(), 0, 0, 0));
        return isReasonableDateUTC(only) ? only : null;
      }
    }
    return null;
  }

  const order   = opts.order || null;
  const yyPivot = opts.yyPivot ?? TWO_DIGIT_YEAR_PIVOT;
  const sep     = opts.sep || null;

  if (order) {
    const d = parseAmbiguousWithOrder(s, order, yyPivot, { excel1904: !!opts.excel1904, sep });
    if (!d || isNaN(d)) return null;
    if (d.getUTCHours() !== 0 || d.getUTCMinutes() !== 0 || d.getUTCSeconds() !== 0) return null;
    return isReasonableDateUTC(d) ? d : null;
  }

  if (!_hasYMDInText(s)) return null;

  if (/^\d{8}$/.test(s)) {
    const Y=+s.slice(0,4), M=+s.slice(4,6), D=+s.slice(6,8);
    if (_validY(Y) && _validM(M) && _validD(D) && D <= _daysInMonth(Y,M)) {
      const d = new Date(Date.UTC(Y, M-1, D, 0,0,0));
      return isReasonableDateUTC(d) ? d : null;
    }
    return null;
  }

  const d = parseFlexibleDate(s, opts);
  if (!d || isNaN(d)) return null;
  if (d.getUTCHours() !== 0 || d.getUTCMinutes() !== 0 || d.getUTCSeconds() !== 0) return null;
  return isReasonableDateUTC(d) ? d : null;
}

function parseDateTimeStrict(text, opts = {}) {
  const s = String(text || '').trim();
  if (!s) return null;

  if (!/\d{1,2}:\d{2}/.test(s)) {
    if (!/^\d{8}\s*\d{4,6}$/.test(s)) return null;
  }

  const order   = opts.order || null;
  const yyPivot = opts.yyPivot ?? TWO_DIGIT_YEAR_PIVOT;
  const sep     = opts.sep || null;

  if (order) {
    const d = parseAmbiguousWithOrder(s, order, yyPivot, { excel1904: !!opts.excel1904, sep });
    if (d && isReasonableDateUTC(d)) return d;
  }

  const m = s.match(/^(\d{4})(\d{2})(\d{2})\s*(\d{2})(\d{2})(\d{2})?$/);
  if (m) {
    const Y=+m[1], Mo=+m[2], D=+m[3], hh=+m[4], mi=+m[5], ss=+(m[6]||0);
    if (_validY(Y) && _validM(Mo) && _validD(D) && D <= _daysInMonth(Y,Mo)) {
      const d = new Date(Date.UTC(Y, Mo-1, D, hh, mi, ss));
      return isReasonableDateUTC(d) ? d : null;
    }
  }

  const d = parseFlexibleDate(s, opts);
  if (!d || isNaN(d)) return null;
  return isReasonableDateUTC(d) ? d : null;
}

/* ------------------------ normalizadores canónicos ---------------------- */
function isDateTimeType(t) { return /^(?:K)?(?:DT|DATETIME(?:\(\d+\))?|TIMESTAMP(?:\(\d+\))?)$/i.test(String(t||'')); }
function isDateType(t)     { return /^(?:K)?(?:DA|DATE)$/i.test(String(t||'')); }
function isTimeType(t)     { return /^(?:K)?(?:TM|TIME)$/i.test(String(t||'')); }

function normalizeSqlDateTime(v, opts={}) {
  if (typeof v === 'number' && isFinite(v)) {
    return _fmtDateTimeUTC(excelSerialToDateUTC(v, { excel1904: !!opts.excel1904 }));
  }
  if (opts.order) {
    const d = parseAmbiguousWithOrder(v, opts.order, opts.yyPivot ?? TWO_DIGIT_YEAR_PIVOT, { excel1904: !!opts.excel1904 });
    if (d) return _fmtDateTimeUTC(d);
  }
  const d = parseFlexibleDate(v, opts);
  return d ? _fmtDateTimeUTC(d) : v;
}
function normalizeSqlDate(v, opts={}) {
  if (typeof v === 'number' && isFinite(v)) {
    return _fmtDateUTC(excelSerialToDateUTC(v, { excel1904: !!opts.excel1904 }));
  }
  if (opts.order) {
    const d = parseAmbiguousWithOrder(v, opts.order, opts.yyPivot ?? TWO_DIGIT_YEAR_PIVOT, { excel1904: !!opts.excel1904 });
    if (d) return _fmtDateUTC(d);
  }
  const s = typeof v === 'string' ? v.trim() : null;
  if (s && /^\d{8}$/.test(s)) {
    const Y=+s.slice(0,4), M=+s.slice(4,6), D=+s.slice(6,8);
    if (_validY(Y) && _validM(M) && _validD(D) && D <= _daysInMonth(Y,M)) {
      return `${Y}-${_pad2(M)}-${_pad2(D)}`;
    }
  }
  const d = parseFlexibleDate(v, opts);
  return d ? _fmtDateUTC(d) : v;
}
function normalizeSqlTime(v, opts={}) {
  if (typeof v === 'number' && v >= 0 && v < 1) {
    const d = new Date(Date.UTC(1970,0,1) + Math.round(v * DAY_MS));
    return _fmtTimeUTC(d);
  }
  const s  = typeof v === 'string' ? v.trim() : null;
  const tp = s ? _parseTimeParts(s) : null;
  if (tp) return `${_pad2(tp.hh)}:${_pad2(tp.mi)}:${_pad2(tp.ss)}`;
  const d = parseFlexibleDate(v, opts);
  return d ? _fmtTimeUTC(d) : v;
}

function normalizeBySqlType(value, sqlType, opts={}) {
  const T = String(sqlType || '').toUpperCase();
  if (isDateTimeType(T)) return normalizeSqlDateTime(value, opts);
  if (isDateType(T))     return normalizeSqlDate(value, opts);
  if (isTimeType(T))     return normalizeSqlTime(value, opts);
  return value;
}
function isDateFamilySqlType(t) {
  const T = String(t || '').toUpperCase();
  return isDateType(T) || isTimeType(T) || isDateTimeType(T);
}

/* ---------------------- util de tiempo / nombres de archivo ------------ */
function isoZWithoutMillis(dateOrIso) {
  const s = (dateOrIso instanceof Date) ? dateOrIso.toISOString() : String(dateOrIso || new Date().toISOString());
  return s.replace(/\.\d{3}Z$/, 'Z');
}
function nowIsoUtcSec() { return isoZWithoutMillis(new Date()); }
function extractIsoDateFromFileBase(fileBase) {
  const m = /-DownloadOn-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)$/i.exec(String(fileBase || ''));
  if (!m) return null;
  return m[1].replace(/T(\d{2})-(\d{2})-(\d{2}\.\d{3})Z$/, (_, hh, mm, ss) => `T${hh}:${mm}:${ss}Z`);
}

/* ----------------------- Formatos conocidos (fechas/horas) -------------- */
const KNOWN_FORMATS = [
  { key:'YYYY-MM-DD', kind:'Date', order:'YMD', re:/^\d{4}-\d{2}-\d{2}$/ },
  { key:'YYYY/MM/DD', kind:'Date', order:'YMD', re:/^\d{4}\/\d{1,2}\/\d{1,2}$/ },
  { key:'YYYY.MM.DD', kind:'Date', order:'YMD', re:/^\d{4}\.\d{1,2}\.\d{1,2}$/ },
  { key:'YYYYMMDD',   kind:'Date', order:'YMD', re:/^\d{8}$/ },

  { key:'DD/MM/YYYY', kind:'Date', order:'DMY', re:/^\d{1,2}\/\d{1,2}\/\d{4}$/ },
  { key:'DD-MM-YYYY', kind:'Date', order:'DMY', re:/^\d{1,2}-\d{1,2}-\d{4}$/ },
  { key:'DD.MM.YYYY', kind:'Date', order:'DMY', re:/^\d{1,2}\.\d{1,2}\.\d{4}$/ },
  { key:'DD/MM/YY',   kind:'Date', order:'DMY', re:/^\d{1,2}\/\d{1,2}\/\d{2}$/ },
  { key:'DD-MM-YY',   kind:'Date', order:'DMY', re:/^\d{1,2}-\d{1,2}-\d{2}$/ },
  { key:'DD-MMM-YYYY',kind:'Date', order:'DMY', re:/^\d{1,2}-[A-Za-z]{3,}-\d{4}$/ },
  { key:'DD-MMM-YY',  kind:'Date', order:'DMY', re:/^\d{1,2}-[A-Za-z]{3,}-\d{2}$/ },

  { key:'MM/DD/YYYY', kind:'Date', order:'MDY', re:/^\d{1,2}\/\d{1,2}\/\d{4}$/ },
  { key:'MM-DD-YYYY', kind:'Date', order:'MDY', re:/^\d{1,2}-\d{1,2}-\d{4}$/ },
  { key:'MM.DD.YYYY', kind:'Date', order:'MDY', re:/^\d{1,2}\.\d{1,2}\.\d{4}$/ },
  { key:'MM/DD/YY',   kind:'Date', order:'MDY', re:/^\d{1,2}\/\d{1,2}\/\d{2}$/ },
  { key:'MM-DD-YY',   kind:'Date', order:'MDY', re:/^\d{1,2}-\d{1,2}-\d{2}$/ },

  { key:'HH:mm',      kind:'Time', order:null,  re:/^\d{1,2}:\d{2}$/ },
  { key:'HH:mm:ss',   kind:'Time', order:null,  re:/^\d{1,2}:\d{2}:\d{2}$/ },
  { key:'hh:mm AM/PM',kind:'Time', order:null,  re:/^\d{1,2}:\d{2}\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)$/i },
  { key:'hh:mm:ss AM/PM',kind:'Time',order:null,re:/^\d{1,2}:\d{2}:\d{2}\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)$/i },

  { key:'YYYY-MM-DD HH:mm',    kind:'DateTime', order:'YMD', re:/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}$/ },
  { key:'YYYY-MM-DD HH:mm:ss', kind:'DateTime', order:'YMD', re:/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}:\d{2}$/ },
  { key:'YYYY/MM/DD HH:mm',    kind:'DateTime', order:'YMD', re:/^\d{4}\/\d{1,2}\/\d{1,2}[ T]\d{1,2}:\d{2}$/ },
  { key:'YYYY/MM/DD HH:mm:ss', kind:'DateTime', order:'YMD', re:/^\d{4}\/\d{1,2}\/\d{1,2}[ T]\d{1,2}:\d{2}:\d{2}$/ },
  { key:'YYYYMMDD HHmm',       kind:'DateTime', order:'YMD', re:/^\d{8}[ T]\d{4}$/ },
  { key:'YYYYMMDD HHmmss',     kind:'DateTime', order:'YMD', re:/^\d{8}[ T]\d{6}$/ },
  { key:'YYYYMMDDHHmm',        kind:'DateTime', order:'YMD', re:/^\d{12}$/ },
  { key:'YYYYMMDDHHmmss',      kind:'DateTime', order:'YMD', re:/^\d{14}$/ },
  { key:'ISO-8601',            kind:'DateTime', order:'YMD', re:/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+\-]\d{2}:\d{2})?$/ },

  { key:'DD/MM/YYYY HH:mm',    kind:'DateTime', order:'DMY', re:/^\d{1,2}\/\d{1,2}\/\d{4}[ T]\d{1,2}:\d{2}$/ },
  { key:'DD/MM/YYYY HH:mm:ss', kind:'DateTime', order:'DMY', re:/^\d{1,2}\/\d{1,2}\/\d{4}[ T]\d{1,2}:\d{2}:\d{2}$/ },
  { key:'DD-MM-YYYY HH:mm',    kind:'DateTime', order:'DMY', re:/^\d{1,2}-\d{1,2}-\d{4}[ T]\d{1,2}:\d{2}$/ },
  { key:'DD-MM-YYYY HH:mm:ss', kind:'DateTime', order:'DMY', re:/^\d{1,2}-\d{1,2}-\d{4}[ T]\d{1,2}:\d{2}:\d{2}$/ },
  { key:'DD-MMM-YYYY HH:mm',   kind:'DateTime', order:'DMY', re:/^\d{1,2}-[A-Za-z]{3,}-\d{4}[ T]\d{1,2}:\d{2}$/ },
  { key:'DD-MMM-YYYY HH:mm:ss',kind:'DateTime', order:'DMY', re:/^\d{1,2}-[A-Za-z]{3,}-\d{4}[ T]\d{1,2}:\d{2}:\d{2}$/ },

  { key:'MM/DD/YYYY HH:mm',    kind:'DateTime', order:'MDY', re:/^\d{1,2}\/\d{1,2}\/\d{4}[ T]\d{1,2}:\d{2}$/ },
  { key:'MM/DD/YYYY HH:mm:ss', kind:'DateTime', order:'MDY', re:/^\d{1,2}\/\d{1,2}\/\d{4}[ T]\d{1,2}:\d{2}:\d{2}$/ },
  { key:'MM-DD-YYYY HH:mm',    kind:'DateTime', order:'MDY', re:/^\d{1,2}-\d{1,2}-\d{4}[ T]\d{1,2}:\d{2}$/ },
  { key:'MM-DD-YYYY HH:mm:ss', kind:'DateTime', order:'MDY', re:/^\d{1,2}-\d{1,2}-\d{4}[ T]\d{1,2}:\d{2}:\d{2}$/ },
];

/* -------------------------- Inferencia numérica ------------------------- */
// Utilidades internas
const _occ = (s, ch) => (s ? (s.split(ch).length - 1) : 0);
const _sanitizeNum = raw =>
  (raw == null ? '' : String(raw).trim())
    .replace(/\s+/g, '')
    .replace(/[^0-9.,()\-]/g, '');
const _lastRunLenAfter = (s, sep) => {
  const i = s.lastIndexOf(sep);
  if (i < 0) return null;
  let k = 0;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j]; if (c >= '0' && c <= '9') k++; else break;
  }
  return k;
};
const _allThree = arr => (arr.length > 0 && arr.every(n => n === 3));
function _extractSign(s) {
  let negative = false, core = s;
  const m = core.match(/^\((.*)\)$/);
  if (m) { negative = true; core = m[1]; }
  if (core.startsWith('-')) { negative = true; core = core.slice(1); }
  return { negative, core };
}
const _applySign = (txt, negative) => (negative && txt && txt !== '0' && txt !== '0.0') ? ('-' + txt) : txt;

function inferSeparatorsFromSample(sample, opts = {}) {
  const rows = (Array.isArray(sample) ? sample : [])
    .map(_sanitizeNum)
    .filter(Boolean)
    .filter(s => /[.,]/.test(s)); // sólo muestras con separadores

  const stats = {
    '.': { present: 0, multi: 0, tailLens: [] },
    ',': { present: 0, multi: 0, tailLens: [] }
  };

  if (rows.length === 0) {
    return {
      mode: 'thousands_only',
      thousandSymbols: new Set(['.', ',']),
      decimalSymbol: null,
      reason: 'no_sep_in_samples',
      stats, _usedRows: rows
    };
  }

  for (const s of rows) {
    for (const sep of ['.', ',']) {
      const cnt = _occ(s, sep);
      if (cnt > 0) {
        stats[sep].present++; if (cnt >= 2) stats[sep].multi++;
        const L = _lastRunLenAfter(s, sep); if (L != null) stats[sep].tailLens.push(L);
      }
    }
  }

  const thousandSymbols = new Set();
  let decimalSymbol = null, reason = 'fallback_decimal';

  for (const sep of ['.', ',']) if (stats[sep].multi > 0) thousandSymbols.add(sep);
  if (thousandSymbols.size > 0) {
    const other = ['.', ','].find(ch => !thousandSymbols.has(ch));
    if (other && stats[other].present > 0 && !_allThree(stats[other].tailLens)) {
      decimalSymbol = other; reason = 'thousands_plus_decimal';
    } else {
      reason = 'rule1_multi_sep';
    }
  }

  if (thousandSymbols.size === 0) {
    for (const sep of ['.', ',']) {
      if (stats[sep].present > 0 && _allThree(stats[sep].tailLens)) thousandSymbols.add(sep);
    }
    if (thousandSymbols.size > 0) reason = 'rule2_const_3';
  }

  if (thousandSymbols.size === 0) {
    const non3Dot = stats['.'].tailLens.filter(n => n !== 3).length;
    const non3Com = stats[','].tailLens.filter(n => n !== 3).length;
    if (non3Dot > non3Com) decimalSymbol = '.';
    else if (non3Com > non3Dot) decimalSymbol = ',';
    else {
      if (stats['.'].present > stats[','].present) decimalSymbol = '.';
      else if (stats[','].present > stats['.'].present) decimalSymbol = ',';
      else decimalSymbol = ','; // empate
    }
  } else if (!decimalSymbol) {
    decimalSymbol = null;
  }

  return {
    mode: decimalSymbol ? 'decimal_present' : 'thousands_only',
    thousandSymbols: thousandSymbols.size ? thousandSymbols : new Set(['.', ','].filter(ch => ch !== decimalSymbol)),
    decimalSymbol,
    reason,
    stats,
    _usedRows: rows
  };
}

function normalizeWithPlan(raw, kind, plan, ctx = {}) {
  if (raw == null || raw === '') return null;

  if (typeof raw === 'number') {
    const s = String(raw);
    if (kind === 'INT' || kind === 'BIGINT' || kind === 'TINYINT') return s.replace(/\..*$/, '');
    return s;
  }

  const alias = ctx.alias || '?';
  const file  = ctx.fileBase || '?';
  const row   = ctx.rowNum ?? '?';

  let s0 = _sanitizeNum(raw);
  if (s0 === '') return null;

  const { negative, core } = _extractSign(s0);
  let s = core;

  const hasDot = s.includes('.'), hasCom = s.includes(',');

  if (plan.mode === 'thousands_only') {
    // padding si hay ≥2 separadores de miles y el último grupo < 3
    for (const sep of plan.thousandSymbols) {
      const cnt = _occ(s, sep);
      if (cnt >= 2) {
        const L = _lastRunLenAfter(s, sep) ?? 0;
        if (L > 0 && L < 3) {
          const add = 3 - L;
          const before = s;
          s = s + '0'.repeat(add);
          //console.warn(`[NUM_PAD] alias=${alias} file=${file} row=${row} sep=${sep} +${add} ${JSON.stringify(before)}→${JSON.stringify(s)}`);
        }
      }
    }
    s = s.replace(/[.,]/g, '');
    if (!/^\d+$/.test(s)) {
      console.warn(`[NUM_FAIL][thousands_only] alias=${alias} file=${file} row=${row} raw=${JSON.stringify(raw)}`);
      return null;
    }
    const out = (kind === 'INT' || kind === 'BIGINT' || kind === 'TINYINT') ? s : s;
    if (hasDot && hasCom) {
      console.debug(`[NUM_NORM][thousands_only] alias=${alias} file=${file} row=${row} raw=${JSON.stringify(raw)} → ${JSON.stringify(_applySign(out, negative))}`);
    }
    return _applySign(out, negative);
  }

  // decimal_present
  const dec = plan.decimalSymbol;
  const idx = dec ? s.lastIndexOf(dec) : -1;
  let intPart = idx >= 0 ? s.slice(0, idx) : s;
  let fracPart = idx >= 0 ? s.slice(idx + 1) : '';

  const rmMiles = txt => txt.replace(/[.,]/g, '');
  intPart = rmMiles(intPart);
  fracPart = rmMiles(fracPart);

  let out = intPart || '0';
  if (fracPart) out += '.' + fracPart;

  if (!/^\d+(\.\d+)?$/.test(out)) {
    console.warn(`[NUM_FAIL][decimal_present] alias=${alias} file=${file} row=${row} raw=${JSON.stringify(raw)}`);
    return null;
  }
  if (kind === 'INT' || kind === 'BIGINT' || kind === 'TINYINT') out = out.replace(/\..*$/, '');

  if (hasDot && hasCom) {
    console.debug(`[NUM_NORM][decimal_present] alias=${alias} file=${file} row=${row} dec=${dec} raw=${JSON.stringify(raw)} → ${JSON.stringify(_applySign(out, negative))}`);
  }
  return _applySign(out, negative);
}

function normalizeSqlNumberLike(raw, kind /* 'DECIMAL' | 'INT' | 'BIGINT' | 'TINYINT' */, ctx = {}) {
  if (raw == null) return null;
  const plan = inferSeparatorsFromSample([raw], { reason: 'single_value_inference' });
  const k = (kind || 'DECIMAL').toUpperCase();
  const KK = (k === 'INT' || k === 'BIGINT' || k === 'TINYINT') ? k : 'DECIMAL';
  return normalizeWithPlan(raw, KK, plan, ctx);
}

/* ------------------ matchedFormat: formatos que calzan con el valor ----- */
function matchedFormat(metaType, excelValue) {
  const T = String(metaType || '').toUpperCase();
  const s = excelValue == null ? '' : String(excelValue).trim();

  const isIntMeta = /^(?:K)?(?:INT(?:\(\d+\))?|BIGINT(?:\(\d+\))?|SMALLINT(?:\(\d+\))?|MEDIUMINT(?:\(\d+\))?|TINYINT(?:\(\d+\))?|YEAR)$/i.test(T);
  const isDecMeta = /^(?:K)?(?:DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL)(?:\s*\(\d+\s*,\s*\d+\))?$/i.test(T);
  const uniq = (arr) => [...new Set(arr)];

  // Date / Time / DateTime
  if (isTimeType(T) || isDateType(T) || isDateTimeType(T)) {
    if (s) {
      const needKind = isTimeType(T) ? 'Time' : isDateType(T) ? 'Date' : 'DateTime';
      let hits = KNOWN_FORMATS.filter(f => f.kind === needKind && f.re.test(s));

      const datePart = s.split(/[ T]/, 1)[0];
      const sepMatch = datePart.match(/[\/\-.]/);
      if (sepMatch && /^\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}$/.test(datePart)) {
        const sep = sepMatch[0];
        const m = new RegExp(`^(\\d{1,2})\\${sep}(\\d{1,2})\\${sep}(\\d{2,4})$`).exec(datePart);
        if (m) {
          const a = +m[1], b = +m[2];
          let force = null;
          if (a > 12 && b <= 12) force = 'DMY';
          else if (b > 12 && a <= 12) force = 'MDY';
          if (force) hits = hits.filter(f => f.order === force);
        }
      }

      if (hits.length) return uniq(hits.map(f => f.key));

      if (
        needKind === 'DateTime' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+\-]\d{2}:\d{2})?$/.test(s)
      ) {
        return ['ISO-8601'];
      }
    }

    if (typeof excelValue === 'number' || (/^[\s+\-]?\d+(\.\d+)?$/.test(s))) {
      return ['EXCEL_SERIAL_OR_EPOCH'];
    }
    return [];
  }

  // Integer
  if (isIntMeta) {
    if (!s) return [];
    if (/^[+\-]?\d+$/.test(s)) return ['0']; // sin separadores
    if (/^[+\-]?\d{1,3}([ ,.\u00A0]\d{3})+$/.test(s)) return ['#,##0']; // miles visibles
    if (/^[+\-]?\d+(?:\.\d+)?[eE][+\-]?\d+$/.test(s)) return ['0E+00']; // científico
    return [];
  }

  // Decimal
  if (isDecMeta) {
    if (!s) return [];
    if (/^[+\-]?\d+(?:\.\d+)?[eE][+\-]?\d+$/.test(s)) return ['0.0E+00'];

    const plan  = inferSeparatorsFromSample([s], { reason: 'matchedFormat' });
    const plain = s.replace(/\s+/g, '');

    if (plan.mode === 'decimal_present' && plan.decimalSymbol) {
      const idx = plain.lastIndexOf(plan.decimalSymbol);
      const fracDigits = idx >= 0 ? plain.slice(idx + 1).replace(/[^\d]/g, '').length : 0;
      const zeros = '0'.repeat(Math.max(1, fracDigits || 1));

      const intPartRaw = idx >= 0 ? s.slice(0, s.indexOf(plan.decimalSymbol)) : s;
      const hasGrouping =
        /^[+\-]?\d{1,3}([ .,\u00A0]\d{3})+$/.test(intPartRaw);

      return [hasGrouping ? `#,##0.${zeros}` : `0.${zeros}`];
    }

    const hasGrouping = /^[+\-]?\d{1,3}([ .,\u00A0]\d{3})+$/.test(s) || /[.,]/.test(plain);
    return [hasGrouping ? '#,##0' : '0'];
  }

  return [];
}

/* ------------------------------ Exports ------------------------------- */
module.exports = {
  // normalización por tipo SQL
  normalizeBySqlType,

  // parsers estrictos
  parseDateTimeStrict,
  parseDateStrict,
  parseTimeStrict,

  // clasificación tipos
  isDateFamilySqlType,

  // fechas auxiliares
  extractIsoDateFromFileBase,
  nowIsoUtcSec,

  // detección de formato por valor
  matchedFormat,

  // números localizados
  normalizeSqlNumberLike,
};