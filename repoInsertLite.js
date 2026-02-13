/* repoInsertLite.js
   ───────────────────────────────────────────────────────────────
   One–shot:
     1) Garantiza .knfo  (se asume creado por excelAutoKNFO)
     2) Sincroniza .repo (sin lista de ficheros)
     3) Crea / altera tabla MariaDB
     4) Inserta / actualiza filas del Excel
   ================================================================= */
const path   = require('path').posix;
const fs     = require('fs').promises;
const Sftp   = require('ssh2-sftp-client');
const crypto = require('crypto');
const { ensureExcelData } = require('./parallelXlsxReader');
const { getRawConnection }  = require('./dbMariaService');
const {
  sftpConfig,
  CAN_BASE_DIR, CAS_BASE_DIR,
  CAN_REPO_DIR, CAS_REPO_DIR,
  SAP_EXCEL_FOLDER,
} = require('./sftpConfig');

const {  
  createNormFn,
  createColComparator,  
  colIndexToLetter,  
} = require('./analysisHelpers');

const {
  normalizeBySqlType,
  parseDateTimeStrict,
  parseDateStrict,
  parseTimeStrict,
  isDateFamilySqlType,
  extractIsoDateFromFileBase,
  nowIsoUtcSec,
  matchedFormat,
  inferDateOrder
} = require('./datetimeUtil');

const { normalizeSqlNumberLike } = require('./numberUtil');
const { logNormalizationFailure, logRowDump, logRowDecision } = require('./repoInsertLiteTracer');
const logger = require('./logger');

// Filtro configurable por ENV para rastrear una fila concreta.
const TRACE_ROW_FILTER = (() => {
  const raw = null;// '{"material_document":"5000692563"}';
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [String(k).toLowerCase(), String(v)])
    );
  } catch {
    return null;
  }
})();

const _keysOf = (o, arr = []) => Object.fromEntries(arr.map(k => [k, o?.[k]]));

const _matchesFilter = (o) => {
  if (!TRACE_ROW_FILTER) return false;
  return Object.entries(TRACE_ROW_FILTER).every(
    ([k, v]) => String(o?.[k] ?? '') === v
  );
};

const _norm = v => (v == null ? '' : String(v).trim());
function computeHash (row, fixedCols = [], segmentId = '') {
  const cols = (fixedCols.length
    ? fixedCols
    : Object.keys(row)
        .filter(k => k !== 'cat_hash_code'
                  && (k === 'cat_datasource' || !/^cat_/i.test(k)))
        .sort());

  const payload = [...cols.map(c => _norm(row[c])), _norm(segmentId)].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}


function buildTableDDL(repo, tbl) {
  if (!tbl) throw new Error('buildTableDDL requiere nombre de tabla');

  /* ——— utilidades ——— */
  const ABBR2SQL = {
    IN: 'INT',
    BI: 'BIGINT',
    TI: 'TINYINT(1)',
    CH: 'CHAR(1)',
    DE: 'DECIMAL(38,10)',
    DT: 'DATETIME',
    DA: 'DATE',
    TM: 'TIME',
    TS: 'TIMESTAMP'
  };

  const toSql = raw => {
     if (!raw) return null;
     let isPk = false;
     let txt = String(raw).trim().toUpperCase();
     if (txt.startsWith('K')) { isPk = true; txt = txt.slice(1); }

     if (/^VC\d+$/.test(txt)) {
       const sql = `VARCHAR(${txt.slice(2)})`;

      return { sql, pk: isPk, isDate: false };
     }
     if (ABBR2SQL[txt]) {
       const sql = ABBR2SQL[txt];

      return { sql, pk: isPk, isDate: isDateFamilySqlType(sql) };
     }
     if (/^(INT|BIGINT|TINYINT\(1\)|CHAR\(1\)|DECIMAL\(38,10\)|DATETIME(?:\(\d+\))?|TIMESTAMP(?:\(\d+\))?|DATE|TIME|VARCHAR\(\d+\))$/.test(txt)) {
      return { sql: txt, pk: isPk, isDate: isDateFamilySqlType(txt) };
     }
     return null; // tipo desconocido → se ignora la columna
  };

  const rawType = def => {
    if (typeof def === 'string') return def;
    if (def && typeof def.type === 'string') return def.type;
    return null;
  }; 

  /* ——— preparar columnas ——— */
  const pkCols     = [];
  const otherCols  = [];
  const dateCols   = [];              // ← aquí guardamos nombres de columnas fecha
  const pkSet      = new Set();       // para evitar índice duplicado sobre PK

  for (const [hdr, def] of Object.entries(repo.cols || {})) {
    if (/^cat_/i.test(hdr)) continue;

    const meta = toSql(rawType(def) || 'VARCHAR(255)');
    if (!meta) continue;

    const ddl = `\`${hdr}\` ${meta.sql}`;
    if (meta.pk) {
      pkCols.push({ hdr, ddl, isDate: !!meta.isDate });
      pkSet.add(hdr.toLowerCase());
    } else {
      otherCols.push({ hdr, ddl, isDate: !!meta.isDate });
    }
    if (meta.isDate) dateCols.push(hdr);
  }
  
  /* ——— columnas de control ——— */
  const ctrlDDL = [
    '`cat_datasource`   CHAR(3)         NOT NULL',
    '`cat_object_pid`  BIGINT UNSIGNED NOT NULL',
    '`cat_hash_code`   CHAR(64)        NOT NULL PRIMARY KEY',
    '`cat_data_date`   JSON            NOT NULL',
    '`cat_source_files` JSON           NOT NULL',
    '`cat_trace_files` JSON            NOT NULL',     // ← NUEVO
    '`cat_trace_rows`  JSON            NOT NULL'      // ← NUEVO
  ];

  /* ——— índices comunes (no-fecha) ——— */
  const norm   = createNormFn(Object.keys(repo.cols || {}));
  const canon  = arr => [...new Set(arr.map(c => norm(c)).filter(c => (repo.cols || {})[c]))];

  const logicalKeySet = canon((repo.__meta__ && repo.__meta__.keyColumns) || []);
  const idxSets = logicalKeySet.length ? [logicalKeySet] : [];

  // índices automáticos sobre columnas que terminan en _code
  otherCols.forEach(c => { if (/code$/i.test(c.hdr)) idxSets.push([c.hdr]); });
  ['cat_datasource', 'cat_data_date', 'cat_source_files', 'cat_object_pid']
    .forEach(c => idxSets.push([c]));

  // índices por fecha (SOLO para CREATE; en ALTER NO se agregan)
  const dateIdxSets = dateCols
    .filter(h => !pkSet.has(String(h).toLowerCase()))  // evitar PK redundante
    .map(h => [h]);

  const idxName = cols => `idx_${cols.join('_')}`.toLowerCase().slice(0, 60);
  const makeKey = arr => `KEY \`${idxName(arr)}\` (${arr.map(c => `\`${c}\``).join(',')})`;

  /* ——— sentencia CREATE ——— */
  const createParts = [
    ...pkCols.map(c => c.ddl),
    ...otherCols.map(c => c.ddl),
    ...ctrlDDL,
    ...idxSets.map(makeKey),       // índices “normales”
    ...dateIdxSets.map(makeKey)    // ← índices de fecha SOLO en CREATE
  ];

  const create = `CREATE TABLE IF NOT EXISTS \`${tbl}\` (\n  `
               + createParts.join(',\n  ')
               + `\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;

  /* ——— sentencias ALTER (idempotentes) ———
     NOTA: aquí NO añadimos índices de fecha; requisito: sólo al nacer. */
  const alter = [
    ...pkCols.map(c  => `ALTER TABLE \`${tbl}\` ADD COLUMN IF NOT EXISTS ${c.ddl};`),
    ...otherCols.map(c => `ALTER TABLE \`${tbl}\` ADD COLUMN IF NOT EXISTS ${c.ddl};`),
    ...ctrlDDL.map(ddl => `ALTER TABLE \`${tbl}\` ADD COLUMN IF NOT EXISTS ${ddl};`),
    ...idxSets.map(arr =>
      `ALTER TABLE \`${tbl}\` ADD INDEX IF NOT EXISTS \`${idxName(arr)}\` (${arr.map(c => `\`${c}\``).join(',')});`)
    // ← sin índices de fecha en ALTER
  ];

  return { tbl, create, alter };
}

function _parseErrRow(e){
  const m = /at row\s+(\d+)/i.exec(e?.sqlMessage || e?.message || '');
  return m ? Math.max(1, parseInt(m[1], 10)) : 1; // 1-based
}
function _parseErrColumn(e){
  const msg = e?.sqlMessage || e?.message || '';
  let m = /column\s+'([^']+)'/i.exec(msg);
  if (m) return m[1];
  m = /column\s+`[^`]+`\.`[^`]+`\.`([^`]+)`/i.exec(msg);
  if (m) return m[1];
  m = /column\s+`([^`]+)`/i.exec(msg);
  if (m) return m[1];
  return null;
}
function _valLen(v){
  return typeof v === 'string' ? v.length : (v == null ? 0 : undefined);
}

async function findExistingHashes (db, tbl, hashes) {
  if (!hashes.length) return new Map();
  const out   = new Map();
  const CHUNK = 1_000;
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const slice   = hashes.slice(i, i + CHUNK);
    const [rows]  = await db.query(
      `SELECT cat_hash_code FROM \`${tbl}\` WHERE cat_hash_code IN (?)`, [slice]);
    rows.forEach(r => out.set(r.cat_hash_code, 1));
  }
  return out;
}

function compressRanges (raw) {
  const nums = [...new Set(raw.map(n => Number(n)).filter(Number.isFinite))].sort((a, b) => a - b);

  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let a = nums[i], b = a;
    while (i + 1 < nums.length && nums[i + 1] === b + 1) b = nums[++i];
    out.push(a === b ? String(a) : `${a}-${b}`);
  }
  return out;
}

function expandRanges (token) {
  if (Array.isArray(token)) return token.flatMap(expandRanges);
  const s = String(token);
  if (/^\d+-\d+$/.test(s)) {
    const [x, y] = s.split('-').map(Number);
    return Array.from({ length: y - x + 1 }, (_, k) => x + k);
  }
  const n = Number(s);
  return Number.isFinite(n) ? [n] : [];
}

async function findUniqueTableByPrefix(db, basePrefix) {
  const [rows] = await db.query(
    `SELECT table_name, create_time, update_time
       FROM information_schema.tables
      WHERE table_schema = DATABASE()
        AND table_name LIKE ?
      ORDER BY table_name ASC`,
    [`${basePrefix}$%`]
  );
  if (!rows || rows.length === 0) return null;

  const staging = rows.find(r => String(r.table_name) === `${basePrefix}$00000000`);
  if (staging) return String(staging.table_name);

  const sorted = rows
    .map(r => ({
      name: String(r.table_name),
      ts: new Date(r.update_time || r.create_time || 0).getTime() || 0
    }))
    .sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));

  return sorted[0]?.name || null;
}

async function bulkUpsertSeparated(
  db,
  table,
  rows,
  dateStr,
  fileBase,
  source,
  hashCols,
  keyCols,
  seenHashes = new Set(),
  segmentId = ''
) {
  const norm = v => (v == null ? '' : String(v).trim());
  const hash16 = txt =>
    (BigInt('0x' + crypto.createHash('sha256').update(txt).digest('hex')) % 10n ** 16n).toString();
  const hash16FromHex = (hex) => {
    try { return (BigInt('0x' + String(hex)) % 10n ** 16n).toString(); }
    catch { return hash16(String(hex)); }
  };

  const _buildTraceFromSrc = (srcObj) => {
    const files = Object.keys(srcObj).sort((a, b) => a.localeCompare(b));
    const tFiles = {};
    const tRows  = {};
    files.forEach((fname, i) => {
      const idx = String(i + 1);
      tFiles[idx] = fname;
      tRows[idx]  = compressRanges(srcObj[fname]);
    });
    return [tFiles, tRows];
  };

  const _logInsertError = async (e, ctx) => {
    const { table, fileBase, allCols, slice } = ctx;
    const rowInBatch = _parseErrRow(e);
    const colName    = _parseErrColumn(e);
    const item       = slice[rowInBatch - 1];
    const colIdx     = colName ? allCols.indexOf(colName) : -1;
    const val        = (item && colIdx >= 0) ? item.vals[colIdx] : undefined;

    let sqlType = null;
    if (colName) {
      try {
        const [[info] = []] = await db.query(
          `SELECT column_type FROM information_schema.columns
             WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
          [table, colName]
        );
        sqlType = info?.column_type || null;
      } catch (_) {}
    }

    const hashIdx = allCols.indexOf('cat_hash_code');
    const hashVal = (item && hashIdx >= 0) ? item.vals[hashIdx] : undefined;
    const excelRows = item?.srcRaw?.[fileBase] ? compressRanges(item.srcRaw[fileBase]) : null;

    if (colName && colName.toLowerCase().includes('date') &&
        typeof val === 'string' && val.trim().toLowerCase() !== '') {
      logNormalizationFailure(colName, val, fileBase, rowInBatch, 'insert_failed_bad_datetime_literal');
      if (item?.proto) logRowDump(item.proto, fileBase, rowInBatch);
    }

    logger.error('TRUNCATED', `Error de truncamiento en inserción`, null, {
      table,
      errorCode: e.code || e.errno || '',
      sqlState: e.sqlState || '',
      sqlMessage: e.sqlMessage || e.message,
      column: colName ?? '?',
      sqlType: sqlType ?? '?',
      rowInBatch,
      colIdx: colIdx >= 0 ? colIdx : '?',
      value: JSON.stringify(val),
      hash: hashVal ?? '?',
      file: fileBase,
      excelRows: excelRows ? excelRows.join(',') : '?'
    });
  };

  const metrics = {
    totalInput: rows?.length || 0,
    groupedByHash: 0,
    withoutKey: 0,
    uniqueHashes: 0,
    newHashes: 0,
    existingHashes: 0,
    inserted: 0,
    updated: 0
  };
  if (!rows?.length) return metrics;

  const userCols = [...new Set(rows.flatMap(Object.keys))]
    .filter(c => !/^cat_/i.test(c))
    .sort(createColComparator(new Set(keyCols)));

  const ctrlCols = [
    'cat_datasource',
    'cat_object_pid',
    'cat_hash_code',
    'cat_data_date',
    'cat_source_files',
    'cat_trace_files',
    'cat_trace_rows'
  ];
  const allCols  = [...userCols, ...ctrlCols];
  const colList  = allCols.map(c => `\`${c}\``).join(',');

  const numericDT = new Set(['int','integer','bigint','tinyint','smallint','mediumint','decimal','numeric','float','double','double precision','bit','year']);
  const dateDT    = new Set(['date','datetime','timestamp','time']);
  const _typeMap = new Map();

  {
    const [rowsInfo] = await db.query(
      `SELECT column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ?`,
      [table]
    );
    for (const r of rowsInfo) {
      const n  = String(r.column_name || '').toLowerCase();
      const dt = String(r.data_type || '').toLowerCase();
      _typeMap.set(n, {
        dataType: dt,
        isNumeric: numericDT.has(dt),
        isDateFamily: dateDT.has(dt)
      });
    }
  }

  const _coerceForCol = (colName, v) => {
    const meta = _typeMap.get(String(colName || '').toLowerCase()) || { dataType: '' };
    const dt = (meta.dataType || '').toLowerCase();
    const isNullToken = (x) => x == null || (typeof x === 'string' && x.trim().toLowerCase() === 'null');
    if (isNullToken(v)) return null;
    if (v === '') {
      if (numericDT.has(dt) || dateDT.has(dt)) return null;
    }
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) {
      if (['int','integer','bigint','tinyint','smallint','mediumint','year'].includes(dt)) {
        return v.replace(/\..*$/, '');
      }
      return v;
    }
    if (typeof v === 'string') {
      const ctx = { alias: colName, fileBase };
      if (['decimal','numeric','float','double'].includes(dt)) return normalizeSqlNumberLike(v, 'DECIMAL', ctx);
      if (['int','integer','bigint','tinyint','smallint','mediumint','year'].includes(dt)) return normalizeSqlNumberLike(v, 'INT', ctx);
    }
    return (v === undefined) ? null : v;
  };

  // Construcción de grupos por hash SIN descartar filas por falta de key
  const byHash = new Map();
  rows.forEach((rec, idx) => {
    const h = rec.cat_hash_code; // ya debe venir calculado
    const existed = byHash.has(h);
    const g = byHash.get(h) || { proto: rec, src: {} };
    (g.src[fileBase] ||= []).push(idx + 2);
    byHash.set(h, g);

    if (_matchesFilter(rec) && existed) {
      logRowDecision('COALESCE_DUP_IN_BATCH', {
        table, fileBase, excelRows: g.src[fileBase], hash: h, keys: _keysOf(rec, keyCols),
        reason: 'same_hash_grouped_in_memory'
      });
    }
  });

  metrics.groupedByHash = byHash.size;
  if (!byHash.size) return metrics;

  const newHashes = [...byHash.keys()].filter(h => !seenHashes.has(h));
  metrics.uniqueHashes = byHash.size;

  const existsMap = await findExistingHashes(db, table, newHashes);
  metrics.existingHashes = existsMap.size;

  for (const [h, { proto, src }] of byHash) {
    if (_matchesFilter(proto)) {
      logRowDecision(existsMap.has(h) ? 'WILL_UPDATE_EXISTING_HASH' : 'WILL_INSERT_NEW_HASH', {
        table, fileBase, excelRows: src[fileBase], hash: h, keys: _keysOf(proto, keyCols)
      });
    }
  }

  const tuples = [];
  const useKeyPid = Array.isArray(keyCols) && keyCols.length > 0;

  for (const [h, { proto, src }] of byHash) {
    if (existsMap.has(h)) continue;
    seenHashes.add(h);

    const srcFactored = Object.fromEntries(
      Object.keys(src).sort((a, b) => b.localeCompare(a))
        .map(k => [k, compressRanges(src[k])])
    );

    const [traceFilesObj, traceRowsObj] = _buildTraceFromSrc(src);

    if (_matchesFilter(proto)) {
      let catIdx = null;
      for (const [idx, fname] of Object.entries(traceFilesObj)) {
        if (fname === fileBase) { catIdx = idx; break; }
      }
      logger.debug('DATE_TRACE', `Traza de fecha detectada`, null, {
        event: 'DATE_TRACE_SRC',
        file: `${fileBase}.xlsx`,
        cat_file_idx: catIdx,
        excel_rows: src[fileBase] ? compressRanges(src[fileBase]) : []
      });
    }

    const userVals = userCols.map(c => _coerceForCol(c, proto[c]));

    // cat_object_pid: desde keyColumns; si no hay keyColumns, derivado de cat_hash_code
    const keyPayload = useKeyPid ? keyCols.map(k => norm(proto[k])).join('|') : null;
    const objectPid  = useKeyPid
      ? hash16((keyPayload || '') + '|' + segmentId)
      : hash16FromHex(h);

    const vals = [
      ...userVals,
      source,
      objectPid,
      h,
      JSON.stringify([dateStr]),
      JSON.stringify(srcFactored),
      JSON.stringify(traceFilesObj),
      JSON.stringify(traceRowsObj)
    ];

    tuples.push({ vals, proto, srcRaw: src, hash: h });
  }

  const MAX_PH = 65535;
  const nCols = allCols.length;
  const batch = Math.max(1, Math.min(5000, Math.floor(MAX_PH / nCols)));

  for (let i = 0; i < tuples.length; i += batch) {
    const slice  = tuples.slice(i, i + batch);
    const values = slice.map(t => t.vals);
    const sql = `INSERT INTO \`${table}\` (${colList}) VALUES ?`;
    try {
      await db.query(sql, [values]);
    } catch (e) {
      await _logInsertError(e, { table, fileBase, allCols, slice });
      throw e;
    }
  }
  metrics.inserted  = tuples.length;
  metrics.newHashes = tuples.length;

  const updSQL = `UPDATE \`${table}\`
  SET cat_data_date = ?, cat_source_files = ?, cat_trace_files = ?, cat_trace_rows = ?
  WHERE cat_hash_code = ?`;

  if (existsMap.size) {
    const [curr] = await db.query(
      `SELECT cat_hash_code, cat_data_date, cat_source_files, cat_trace_files, cat_trace_rows
         FROM \`${table}\`
        WHERE cat_hash_code IN (?)`, [[...existsMap.keys()]]
    );
    const curMap = new Map((curr || []).map(r => [
      r.cat_hash_code,
      {
        dates: JSON.parse(r.cat_data_date || '[]'),
        files: r.cat_source_files ? JSON.parse(r.cat_source_files) : {},
        tFiles: r.cat_trace_files ? JSON.parse(r.cat_trace_files) : {},
        tRows : r.cat_trace_rows  ? JSON.parse(r.cat_trace_rows)  : {}
      }
    ]));

    const stmt = await db.prepare(updSQL);
    try {
      for (const [h, { src, proto }] of byHash) {
        if (!existsMap.has(h)) continue;

        const cur   = curMap.get(h) || { dates: [], files: {}, tFiles: {}, tRows: {} };
        const dates = [...new Set([dateStr, ...cur.dates])].sort((a, b) => b.localeCompare(a));

        const filesMerged = { ...cur.files };
        for (const [f, arr] of Object.entries(src)) {
          const prevNums = expandRanges(filesMerged[f] || []);
          filesMerged[f] = compressRanges([...prevNums, ...arr]);
        }
        const filesOrdered = Object.fromEntries(
          Object.keys(filesMerged).sort((a, b) => b.localeCompare(a)).map(k => [k, filesMerged[k]])
        );

        const idxByFile = new Map(
          Object.entries(cur.tFiles).map(([idx, fname]) => [String(fname), String(idx)])
        );
        let nextIdx = Object.keys(cur.tFiles).map(n => +n).filter(Number.isFinite).reduce((a,b)=>Math.max(a,b), 0) + 1;

        const tFiles = { ...cur.tFiles };
        const tRows  = { ...cur.tRows };

        for (const [f, arr] of Object.entries(src)) {
          let idx = idxByFile.get(f);
          if (!idx) {
            idx = String(nextIdx++);
            tFiles[idx] = f;
            tRows[idx]  = compressRanges(arr);
            idxByFile.set(f, idx);
          } else {
            const prevNums = expandRanges(tRows[idx] || []);
            tRows[idx] = compressRanges([...prevNums, ...arr]);
          }
        }

        const orderIdx = (obj) => Object.fromEntries(Object.keys(obj).sort((a,b)=>Number(a)-Number(b)).map(k => [k, obj[k]]));

        await stmt.execute([
          JSON.stringify(dates),
          JSON.stringify(filesOrdered),
          JSON.stringify(orderIdx(tFiles)),
          JSON.stringify(orderIdx(tRows)),
          h
        ]);

        if (_matchesFilter(proto)) {
          logRowDecision('UPDATED_EXISTING', {
            table, fileBase, excelRows: src[fileBase], hash: h, keys: _keysOf(proto, keyCols)
          });
        }
      }
    } finally {
      try { await stmt.close(); } catch {}
    }
    metrics.updated = existsMap.size;
  }

  return metrics;
}

/* ───────── Helper: Leer JSON del File Monitor ───────── */
async function readFileMonitorJson(jsonPath) {
  // Los archivos JSON del file-monitor están en el servidor SFTP 10.4.0.2
  // Intentar leer desde SFTP primero
  const SftpClient = require('ssh2-sftp-client');
  let sftp = null;
  try {
    sftp = new SftpClient();
    await sftp.connect(sftpConfig);
    // La ruta ya es correcta: /home/fits/file-monitor/data/files_*.json
    const sftpPath = jsonPath;
    
    try {
      const content = await sftp.get(sftpPath);
      const parsed = JSON.parse(content.toString('utf8'));
      if (sftp) try { await sftp.end(); } catch {}
      return parsed;
    } catch (sftpError) {
      if (sftp) try { await sftp.end(); } catch {}
      // Si falla SFTP, intentar lectura local como fallback
      try {
        const content = await fs.readFile(jsonPath, 'utf8');
        return JSON.parse(content);
      } catch (localError) {
        // No mostrar error si el archivo simplemente no existe (comportamiento normal)
        if (localError.code === 'ENOENT' || sftpError.message?.includes('No such file')) {
          return {};
        }
        throw localError;
      }
    }
  } catch (e) {
    if (sftp) try { await sftp.end(); } catch {}
    // Fallback a lectura local si SFTP no está disponible
    try {
      const content = await fs.readFile(jsonPath, 'utf8');
      return JSON.parse(content);
    } catch (localError) {
      if (localError.code === 'ENOENT') return {};
      throw localError;
    }
  }
}

/* ───────── Helper: Buscar archivo .meta en JSON ───────── */
function findMetaInJson(filesMetaJson, fileBase, baseDir, metaRoot) {
  const fileBaseLower = fileBase.toLowerCase();
  const metaRootLower = metaRoot.toLowerCase();
  
  for (const [rutaCompleta, info] of Object.entries(filesMetaJson)) {
    if (!info || typeof info !== 'object') continue;
    
    const nombre = info.nombre || path.basename(rutaCompleta);
    if (!nombre.toLowerCase().endsWith('.meta')) continue;
    
    const nombreBase = nombre.replace(/\.meta$/i, '');
    if (nombreBase.toLowerCase() !== fileBaseLower) continue;
    
    // Verificar que esté en el directorio meta correcto
    const rutaLower = rutaCompleta.toLowerCase();
    if (!rutaLower.includes(metaRootLower)) continue;
    
    // Extraer nombre de tabla desde la ruta: .../meta/meta/TABLA/archivo.meta
    const metaMatch = rutaCompleta.match(/\/meta\/meta\/([^\/]+)\/[^\/]+\.meta$/);
    if (!metaMatch) continue;
    
    const tableName = metaMatch[1];
    return {
      tbl: tableName,
      full: rutaCompleta,
      fileInfo: info
    };
  }
  
  return null;
}

/* 1. localiza .meta y lo parsea ── optimizado para usar File Monitor JSON */
async function loadMeta (sftp, metaRoot, fileBase) {
  // Intentar primero con File Monitor JSON (más rápido)
  const FILE_MONITOR_DATA_DIR = process.env.FILE_MONITOR_DATA_DIR || '/home/fits/file-monitor/data';
  const FILES_META_JSON = path.join(FILE_MONITOR_DATA_DIR, 'files_meta.json');
  
  try {
    const filesMetaJson = await readFileMonitorJson(FILES_META_JSON);
    
    // Determinar baseDir desde metaRoot
    const baseDir = metaRoot.includes('/can/') ? CAN_BASE_DIR : CAS_BASE_DIR;
    const metaInfo = findMetaInJson(filesMetaJson, fileBase, baseDir, metaRoot);
    
    if (metaInfo) {
      // Leer el archivo .meta desde la ruta encontrada
      const metaContent = await fs.readFile(metaInfo.full, 'utf8');
      const metaObj = JSON.parse(metaContent);
      return { tblName: metaInfo.tbl, metaObj };
    }
  } catch (e) {
    // Si falla con JSON, continuar con método SFTP (fallback)
    logger.warn('LOAD_META', `No se pudo usar File Monitor JSON, usando SFTP como fallback`, null, {
      error: e.message,
      fileBase
    });
  }
  
  // Fallback: método original con SFTP
  async function walkLevel (dir, target) {
    for (const ent of await sftp.list(dir)) {
      if (ent.type !== 'd') continue;
      const p1 = path.join(dir, ent.name, `${target}.meta`);
      if (await sftp.exists(p1)) return { tbl: ent.name, full: p1 };
      /* segundo nivel */
      for (const ent2 of await sftp.list(path.join(dir, ent.name))) {
        if (ent2.type !== 'd') continue;
        const p2 = path.join(dir, ent.name, ent2.name, `${target}.meta`);
        if (await sftp.exists(p2)) return { tbl: ent2.name, full: p2 };
      }
    }
    return null;
  }

  const info = await walkLevel(metaRoot, fileBase);
  if (!info) throw new Error(`.meta for "${fileBase}.xlsx" not found under ${metaRoot}`);
  const metaObj = JSON.parse((await sftp.get(info.full)).toString('utf8'));
  return { tblName: info.tbl, metaObj };
}

/* 2. crea / actualiza archivo .repo ── ahora recibe sftp y repoDir */
/* 2. crea / actualiza archivo .repo ── ahora recibe sftp y repoDir */
async function ensureRepo (sftp, repoDir, tblName, metaObj) {
  await sftp.mkdir(repoDir, true).catch(() => {});
  const repoPath   = path.join(repoDir, `${tblName}.repo`);
  const repoExists = await sftp.exists(repoPath);

  const normHdr = createNormFn(Object.values(metaObj.normHdrByColumn || {}));
  const aliasOf = k => metaObj.normHdrByColumn?.[k] || normHdr(k);

  function guessSqlTypeFromValue(raw, opts = {}) {
    const s = raw == null ? '' : String(raw).trim();
    const order = opts.order || 'DMY';
    if (!s) return 'VARCHAR(50)';
    if (parseTimeStrict(s))                          return 'TIME';
    if (parseDateTimeStrict(s, { order }))          return 'DATETIME';
    if (parseDateStrict(s, { order }))              return 'DATE';
    if (/^-?\d+$/.test(s))                          return 'INT';
    if (/^-?\d+[.,]\d+$/.test(s))                   return 'DECIMAL(38,10)';
    if (/^\d{8}$/.test(s))                          return 'DATE';       // YYYYMMDD
    if (/^\d{12}(\d{2})?$/.test(s))                 return 'DATETIME';   // YYYYMMDDHHmm[ss]
    return 'VARCHAR(50)';
  }

  const addSegCols = (cols, seg) => {
    if (!seg) return;
    for (const [k, v] of Object.entries(seg)) {
      const a = aliasOf(k);
      if (/^cat_/i.test(a) || cols[a]) continue;
      cols[a] = { type: guessSqlTypeFromValue(v, { order: 'DMY' }) };
    }
  };

  if (repoExists) {
    const repo = JSON.parse((await sftp.get(repoPath)).toString('utf8'));
    addSegCols(repo.cols, metaObj.segmentFields);
    await sftp.put(Buffer.from(JSON.stringify(repo, null, 2)), repoPath);
    return { repo, keyCanon: repo.__meta__.keyColumns || [], repoPath };
  }

  /* crea repo desde cero */
  const keyOrig = new Set(metaObj.keyColumns || []);
  const cols = {};
  for (const [orig, info] of Object.entries(metaObj.columns || {})) {
    const a = aliasOf(orig);
    const isPk = keyOrig.has(orig);
    const dt   = (info.DataType || info.type || 'VARCHAR(255)').toUpperCase();
    cols[a] = { type: (isPk ? 'K' : '') + dt };
  }
  addSegCols(cols, metaObj.segmentFields);

  const keyCanon = (metaObj.keyColumns || []).map(aliasOf);
  const repo = {
    __meta__: { ...metaObj, keyColumns: keyCanon },
    cols    : Object.fromEntries(
      Object.entries(cols).sort(([a], [b]) =>
        createColComparator(new Set(keyCanon))(a, b))
    )
  };
  await sftp.put(Buffer.from(JSON.stringify(repo, null, 2)), repoPath);
  return { repo, keyCanon, repoPath };
}

function parseSqlType (txt = '') {
  const t = String(txt).trim().toUpperCase();
  if (/^VARCHAR\((\d+)\)$/.test(t))               return { kind: 'VARCHAR', len: +RegExp.$1 };
  if (/^CHAR\((\d+)\)$/.test(t))                  return { kind: 'CHAR',    len: +RegExp.$1 };
  if (/^DECIMAL\((\d+),\s*(\d+)\)$/.test(t))      return { kind: 'DECIMAL', p: +RegExp.$1, s: +RegExp.$2 };
  if (t === 'DATE')                                return { kind: 'DATE' };
  if (t === 'TIME')                                return { kind: 'TIME' };
  if (t.startsWith('DATETIME'))                    return { kind: 'DATETIME' };
  if (t.startsWith('TIMESTAMP'))                   return { kind: 'TIMESTAMP' };
  if (t === 'INT' || /^INT\(\d+\)$/.test(t))      return { kind: 'INT' };
  if (t === 'BIGINT' || /^BIGINT\(\d+\)$/.test(t))return { kind: 'BIGINT' };
  if (/^TINYINT\(\d+\)$/.test(t))                  return { kind: 'TINYINT' };
  return { kind: 'OTHER' };
}

async function applyMetaColumnWidening (db, tbl, metaObj, dbg = ()=>{}) {
  // 1) mapa deseado por **alias**, no por header original
  const normHdr = createNormFn(Object.values(metaObj.normHdrByColumn || {}));
  const aliasOf = k => metaObj.normHdrByColumn?.[k] || normHdr(k);

  const want = {}; // alias(lower) -> SQL deseado (sin 'K')
  for (const [orig, info] of Object.entries(metaObj.columns || {})) {
    const alias = aliasOf(orig);
    if (!alias) continue;
    const sqlDef = String(info.DataType || info.type || '').trim().toUpperCase();
    if (!sqlDef) continue;
    want[alias.toLowerCase()] = sqlDef.startsWith('K') ? sqlDef.slice(1) : sqlDef;
  }
  if (!Object.keys(want).length) return;

  // 2) tipos actuales reales
  const [rows] = await db.query(
    `SELECT column_name, column_type
       FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ?`,
    [tbl]
  );
  const curr = Object.fromEntries(
    rows.map(r => [r.column_name.toLowerCase(), r.column_type.toUpperCase()])
  );

  // 3) decidir ALTERs (widen + migración de tipo si es fecha/hora)
  const alters = [];

  for (const [aliasLower, wantSql] of Object.entries(want)) {
    const haveSql = curr[aliasLower];
    if (!haveSql) continue;

    const have = parseSqlType(haveSql);
    const need = parseSqlType(wantSql);

    let mustAlter = false;

    // ensanche clásico
    if (have.kind === 'VARCHAR' && need.kind === 'VARCHAR' && (need.len || 0) > (have.len || 0)) {
      mustAlter = true;
    } else if (have.kind === 'CHAR' && need.kind === 'VARCHAR') {
      mustAlter = true;
    } else if (have.kind === 'DECIMAL' && need.kind === 'DECIMAL' &&
               ((need.p || 0) > (have.p || 0) || (need.s || 0) > (have.s || 0))) {
      mustAlter = true;
    }

    // *** migraciones de tipo dirigidas por .meta ***
    const isDateFamily = (k) => ['DATE','TIME','DATETIME','TIMESTAMP'].includes(k);
    if (isDateFamily(need.kind) && have.kind !== need.kind) {
      // INT/VARCHAR/CHAR/DECIMAL -> DATE/TIME/DATETIME/TIMESTAMP
      mustAlter = true;
    }

    // cuando .meta pide VARCHAR y la real está en otro tipo "más estrecho"
    if (need.kind === 'VARCHAR' &&
        (have.kind !== 'VARCHAR' || (need.len || 0) > (have.len || 0))) {
      mustAlter = true;
    }

    if (mustAlter) {
      alters.push(`MODIFY COLUMN \`${aliasLower}\` ${wantSql}`);
    }
  }

  if (alters.length) {
    const sql = `ALTER TABLE \`${tbl}\`\n  ${alters.join(',\n  ')};`;
    dbg('DDL', `WIDEN/TYPE ${alters.length} col(s)`);
    await db.query(sql);
  }
}

/* ────────────────────────────────────────────────────────────────
 *  syncTableDDL – reescrita para usar applyMetaColumnWidening
 * ──────────────────────────────────────────────────────────────── */
async function syncTableDDL (db, repo, tblName, dbg, metaObj) {
  const { create, alter } = buildTableDDL(repo, tblName);

  const [[{ cnt }]] = await db.query(
    `SELECT COUNT(*) cnt
       FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name = ?`, [tblName]);

      if (!cnt) {
        dbg('DDL', 'CREATE');
        await db.query(create); // ← texto plano, sin prepared
      } else {
        dbg('DDL', 'ALTER');
        for (const st of alter) await db.query(st); // ← texto plano
        await applyMetaColumnWidening(db, tblName, metaObj, dbg);
      }
}

// 4. leer Excel → grid crudo + cuentas de formato y formato elegido
async function parseExcel (sftp, excelDir, file, metaObj) {
  const remotePath = path.join(excelDir, file);
  const buf        = await sftp.get(remotePath);

  const report = (relPct, msg) => logger.debug('READ', `${file}: ${msg}`, null, {
    file,
    progress: relPct ? `${(relPct * 100).toFixed(1)}%` : null
  });

  const {
    headers: hdrsIn,
    rawColumnsData,
    totalRows,
    rowsWithData
  } = await ensureExcelData(buf, { fileName: file, report, ioSlice: 0.02 });

  const rawHeaders = (hdrsIn || []).map(h => String(h ?? '').trim());

  // ─── Correlativos #n por base (izq→der). #1 se omite ───
  const baseOf = (h) =>
    String(h || '')
      .replace(/::[A-Za-z]+$/, '')
      .replace(/\s*#\d+\s*$/, '')
      .trim();

  const seen = new Map(); // base -> count
  const headers = rawHeaders.map((h) => {
    const b = baseOf(h);
    const n = (seen.get(b) || 0) + 1;
    seen.set(b, n);
    return n === 1 ? b : `${b}#${n}`;
  });

  // Índice alias → DataType a partir del .meta
  const { toAlias } = makeHeaderResolver(metaObj);
  const aliasToSqlType = {};
  for (const [origKey, info] of Object.entries(metaObj?.columns || {})) {
    const alias = metaObj?.normHdrByColumn?.[origKey];
    if (alias) {
      aliasToSqlType[String(alias).toLowerCase()] =
        String(info?.DataType || info?.type || 'VARCHAR(255)').toUpperCase();
    }
  }

  // Tipo SQL esperado por columna resolviendo primero por alias (robusto a Header, Header#n, Header::A)
  const dataTypeByCol = headers.map((h, idx) => {
    const a = toAlias(h, idx + 1);
    if (a) {
      const t = aliasToSqlType[String(a).toLowerCase()];
      if (t) return t;
    }
    const baseNoLetter = h.replace(/::[A-Za-z]+$/, '').trim();
    const baseNoHash   = baseNoLetter.replace(/\s*#\d+$/, '').trim();
    const info = metaObj?.columns?.[h]
              || metaObj?.columns?.[baseNoLetter]
              || metaObj?.columns?.[baseNoHash];
    return String(info?.DataType || 'VARCHAR(255)').toUpperCase();
  });

  const nCols   = headers.length;
  const colData = (hdrsIn || []).map(h => rawColumnsData?.[h] || []);
  const nRows   = Math.max(0, ...colData.map(a => a.length));

  // ← conteo plano por token de formato: [{ 'DD/MM/YY': 2, ... }, ...]
  const formatFreqByCol = Array.from({ length: nCols }, () => ({}));

  const grid = [headers];
  for (let r = 0; r < nRows; r++) {
    const row = new Array(nCols);
    for (let c = 0; c < nCols; c++) {
      const v = Object.prototype.hasOwnProperty.call(colData[c], r) ? colData[c][r] : null;
      row[c] = v;

      if (v != null && String(v).trim() !== '') {
        const sqlType = dataTypeByCol[c];
        const fmtRet  = matchedFormat(sqlType, String(v).trim());
        const tokens  = Array.isArray(fmtRet) ? fmtRet
                        : (fmtRet == null ? [] : [fmtRet]);

        for (const t of tokens) {
          const tok = String(
            typeof t === 'string' ? t :
            (t && typeof t === 'object' && typeof t.fmt === 'string' ? t.fmt : t)
          );
          if (!tok) continue;
          const bucket = formatFreqByCol[c];
          bucket[tok] = (bucket[tok] || 0) + 1;
        }
      }
    }
    grid.push(row);
  }

  if (!grid.length || (grid.length === 1 && nCols > 0 && (nRows === 0))) {
    logger.warn('READ', `Grid vacío o sin filas`, null, {
      file,
      headers: nCols,
      rowsWithData,
      totalRows
    });
  }

  // elige el formato con mayor conteo por columna
  const pickedFmtByCol = Array.from({ length: nCols }, (_, c) => {
    const freq = formatFreqByCol[c];
    let best = null, max = -1;
    for (const [tok, count] of Object.entries(freq)) {
      if (count > max) { max = count; best = tok; }
    }
    return best; // puede ser null
  });

  return { grid, headers, dataTypeByCol, formatFreqByCol, pickedFmtByCol };
}

// ───────────────────────────────────────────────────────────────
// REEMPLAZO: makeHeaderResolver
//  - Soporta claves en .meta tipo "Header", "Header#2" y "Header::A"
//  - Si sólo existe una variante por base en .meta, permite mapear
//    "Header" (sin #n) a ese alias único.
// ───────────────────────────────────────────────────────────────
function makeHeaderResolver(metaObj = {}) {
  const metaMap = metaObj.normHdrByColumn || {};

  const canon = s => String(s || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();

  const parseKey = (raw) => {
    const txt = String(raw || '').trim();

    // 1) separar posible ::Letra al final (p.ej. "Header::A")
    let m = txt.match(/^(.*?)(?:::\s*([A-Za-z]))$/);
    let basePart = m ? m[1] : txt;
    const letter = m ? m[2].toUpperCase() : null;

    // 2) separar posible #n al final (p.ej. "Header#2")
    m = basePart.match(/^(.*?)(?:#(\d+))?$/);
    const base = canon(m ? m[1] : basePart);
    const index = m && m[2] ? Number(m[2]) : null;

    return { base, index, letter };
  };

  const keyStr = ({ base, index, letter }) =>
    `${base}${index ? `#${index}` : ''}${letter ? `::${letter}` : ''}`;

  // exactMap: clave normalizada completa -> alias (en minúsculas)
  const exactMap = new Map();
  // baseBuckets: base -> conjunto de alias (para detectar ambigüedad por base)
  const baseBuckets = new Map();
  // válido si es alias declarado en el .meta
  const validAlias = new Set(Object.values(metaMap).map(a => String(a || '').toLowerCase()));

  for (const [rawKey, rawAlias] of Object.entries(metaMap)) {
    const alias = String(rawAlias || '').toLowerCase();
    if (!alias) continue;
    const k = parseKey(rawKey);
    exactMap.set(keyStr(k), alias);

    const arr = baseBuckets.get(k.base) || new Set();
    arr.add(alias);
    baseBuckets.set(k.base, arr);
  }

  // baseMap: si una base sólo mapea a 1 alias en todo el .meta → fallback válido
  const baseMap = new Map();
  for (const [base, set] of baseBuckets.entries()) {
    const uniq = [...set];
    baseMap.set(base, uniq.length === 1 ? uniq[0] : null);
  }

  function toAlias(headerText, colIdx1based) {
    if (!headerText) return null;
    const k0 = parseKey(headerText);

    // 1) intento exacto con lo que venga (Header, Header#n o Header::A)
    const a1 = exactMap.get(keyStr(k0));
    if (a1) return a1;

    // 2) si no traía ::letra, probamos derivar por índice de columna
    if (!k0.letter && Number.isFinite(colIdx1based)) {
      const withLetter = { ...k0, letter: colIndexToLetter(colIdx1based) };
      const a2 = exactMap.get(keyStr(withLetter));
      if (a2) return a2;
    }

    // 3) fallback por base si NO es ambigua en el .meta
    const a3 = baseMap.get(k0.base);
    return a3 || null;
  }

  return { toAlias, validAlias };
}

// NUEVO — mapea un token de formato (pickedFmtByCol) a un "order" para parseo
function orderFromFormatToken(fmt) {
  if (!fmt) return null;
  const k = String(fmt).toUpperCase();

  // Normalizamos separadores para simplificar (., -, / → /)
  const s = k.replace(/[.\-]/g, '/');

  // Casos no-fecha: devolvemos null (no forzar orden)
  if (/^(0|#,##0|0\.0E\+00|0E\+00)$/i.test(s)) return null;
  if (/^(HH:MM(?::SS)?(?:\s*(?:AM|PM|A\.?M\.?|P\.?M\.?)\s*)?)$/i.test(s)) return null;

  // ISO y YYYY-first
  if (k === 'ISO-8601' || s.startsWith('YYYY')) return 'YMD';
  if (/^YYYYMMDD/.test(s)) return 'YMD';

  // Formatos que arrancan por día → DMY (incluye DD-MMM-YYYY y variantes)
  if (s.startsWith('DD/')) return 'DMY';
  if (/^DD\/MMM\/(YY|YYYY)/.test(s)) return 'DMY';

  // Formatos que arrancan por mes → MDY
  if (s.startsWith('MM/')) return 'MDY';

  // En DateTime, mismo criterio: mirar el primer token de fecha
  if (/ (HH|H):/.test(s)) {
    const datePart = s.split(' ')[0];
    if (datePart.startsWith('YYYY')) return 'YMD';
    if (datePart.startsWith('DD/'))  return 'DMY';
    if (datePart.startsWith('MM/'))  return 'MDY';
  }

  // Si no pudimos inferir, no forzamos orden
  return null;
}

function parseRows (parseOut, repo, metaObj, source, dbg, fileBase) {
  const { grid, headers, pickedFmtByCol, formatFreqByCol } = parseOut || {};
  if (!Array.isArray(grid) || grid.length === 0) {
    return {
      rows: [],
      rows2: [],
      metaHashCanon: [],
      hashCols2: [],
      segPairs: null,
      headerDiag: { totalHeaders: 0, matched: 0, extrasIgnored: 0, sampleExtras: [], missingMeta: [] },
      repoForDDL: { __meta__: repo.__meta__, cols: {} },
      ramMapping: new Map()
    };
  }

  const normHdrMap = metaObj.normHdrByColumn || {};
  const keysOrig   = new Set(metaObj.keyColumns || []);
  const normMeta   = createNormFn(Object.keys(normHdrMap));
  const toBaseText = (h) => String(h || '').replace(/::[A-Za-z]+$/, '').replace(/\s*#\d+$/, '').trim();

  const findMetaKeyByBase = (base) => {
    const baseNorm = normMeta(base);
    for (const k of Object.keys(normHdrMap)) {
      const kb = toBaseText(k);
      if (normMeta(kb) === baseNorm) return k;
    }
    return null;
  };

  const colStats = headers.map((h, idx) => {
    const idx1 = idx + 1;
    const fmt  = pickedFmtByCol[idx] || null;
    const order = orderFromFormatToken(fmt);

    const metaKeyExact = Object.prototype.hasOwnProperty.call(normHdrMap, h) ? h : null;
    const metaKeyByBase = metaKeyExact || findMetaKeyByBase(toBaseText(h));

    const aliasExact = metaKeyByBase ? String(normHdrMap[metaKeyByBase]).toLowerCase() : null;
    const { base: aliasBase } = splitAliasCorrelative(aliasExact || normMeta(h));

    const colInfo = metaObj?.columns?.[metaKeyByBase] || metaObj?.columns?.[h] || null;
    const sqlType = String(colInfo?.DataType || 'VARCHAR(255)').toUpperCase();

    return {
      header: h,
      baseText: toBaseText(h),
      idx,
      order,
      pickedFmt: fmt || null,
      metaKeyUsed: metaKeyByBase,
      aliasExact,
      aliasBase,
      sqlType,
      metaZerosOnly: Array.isArray(colInfo?.possibleUses)
        ? colInfo.possibleUses.includes('ZerosOnly')
        : false
    };
  });

  // Completar orden por columna si no hubo pickedFmt (inferDateOrder)
  const needOrderIdx = colStats
    .filter(s => !s.order && /^(?:K)?(?:DA|DATE|DT|DATETIME|TIMESTAMP)/i.test(s.sqlType))
    .map(s => s.idx);

  if (needOrderIdx.length) {
    const samples = new Map(needOrderIdx.map(i => [i, []]));
    const cap = 5000;
    for (let r = 1; r < grid.length; r++) {
      const src = grid[r] || [];
      for (const i of needOrderIdx) {
        const raw = src[i];
        const txt = raw == null ? '' : String(raw).trim();
        if (txt) {
          const arr = samples.get(i);
          if (arr.length < cap) arr.push(txt);
        }
      }
    }
    for (const [i, arr] of samples.entries()) {
      const inf = inferDateOrder(arr, { prefer: 'DMY', maxScan: cap });
      if (inf && inf.order && (inf.confidence || 0) >= 0.60) {
        const s = colStats.find(x => x.idx === i);
        if (s) s.order = inf.order;
      }
    }
  }

  for (let r = 1; r < grid.length; r++) {
    const row = grid[r] || [];
    for (const s of colStats) {
      const v0 = row[s.idx];
      const txt = v0 == null ? '' : String(v0).trim();
      if (txt !== '') s.nonEmpty = true;

      const t = s.sqlType;
      const isNumeric = /^(INT|BIGINT|TINYINT|SMALLINT|DECIMAL|NUMERIC|FLOAT|DOUBLE)/i.test(t);
      if (isNumeric) {
        const canon = normalizeSqlNumberLike(txt, 'DECIMAL', { alias: s.aliasBase, fileBase });
        if (canon && !/^[-+]?0+(?:\.0+)?$/.test(canon)) s.hasNonZero = true;
      }
    }
  }

  const keepFlags = new Map();
  colStats.forEach(s => {
    const isKey = keysOrig.has(s.baseText) || keysOrig.has(s.metaKeyUsed);
    const keep = isKey || (s.nonEmpty && (!s.metaZerosOnly || s.hasNonZero));
    keepFlags.set(s.idx, keep);
  });

  const byBase = new Map();
  for (const s of colStats) {
    if (!keepFlags.get(s.idx)) continue;
    const arr = byBase.get(s.aliasBase) || [];
    arr.push(s);
    byBase.set(s.aliasBase, arr);
  }

  const ramMapping = new Map();
  const repoColsOut = {};
  const destMap = new Map(); // destAlias -> { srcIdx, sqlType, pickedFmt, order, header }

  const mkCaster = (sqlType, order) => {
    const vlim = (/^VARCHAR\((\d+)\)$/i.test(sqlType) ? Number(RegExp.$1) : null);
    return (v) => {
      if (v == null) return null;
      if (typeof v === 'string' && v.trim().toLowerCase() === 'null') return null;
      const y = order ? normalizeBySqlType(v, sqlType, { order }) : normalizeBySqlType(v, sqlType);
      if (y == null) return null;
      if (vlim != null) {
        const s = String(y);
        return s.length > vlim ? s.slice(0, vlim) : s;
      }
      return y;
    };
  };

  for (const [aliasBase, arr] of byBase.entries()) {
    arr.sort((a, b) => a.idx - b.idx);
    let destAliases = [];
    if (arr.length === 1) destAliases = [aliasBase];
    else destAliases = arr.map((_, k) => (k === 0 ? aliasBase : `${aliasBase}${k + 1}`));

    arr.forEach((s, k) => {
      const destAlias = destAliases[k];
      const caster = mkCaster(s.sqlType, s.order);
      ramMapping.set(s.header, {
        srcIdx: s.idx,
        srcHeader: s.header,
        aliasBase,
        destAlias,
        sqlType: s.sqlType,
        caster
      });
      destMap.set(destAlias, {
        srcIdx: s.idx,
        sqlType: s.sqlType,
        pickedFmt: s.pickedFmt,
        order: s.order,
        header: s.header
      });

      const was = repo?.cols?.[destAlias]?.type || repo?.cols?.[aliasBase]?.type;
      const isPk = keysOrig.has(s.baseText) || keysOrig.has(s.metaKeyUsed);
      const finalType = (was ? was.replace(/^K/i, '') : s.sqlType);
      repoColsOut[destAlias] = { type: (isPk ? 'K' : '') + finalType };
    });
  }

  const segPairs = (metaObj.segmentFields && typeof metaObj.segmentFields === 'object')
    ? metaObj.segmentFields : null;
  if (segPairs) {
    for (const [k, v] of Object.entries(segPairs)) {
      const alias = createNormFn([])(k);
      if (/^cat_/i.test(alias)) continue;
      const info = metaObj.columns?.[k] || null;
      const sqlT = String(info?.DataType || 'VARCHAR(255)').toUpperCase();
      if (!repoColsOut[alias]) repoColsOut[alias] = { type: sqlT };
    }
  }

  const rows2 = [];
  for (let r = 1; r < grid.length; r++) {
    const src = grid[r] || [];
    const out = {};
    let hasAny = false;

    for (const m of ramMapping.values()) {
      const raw = src[m.srcIdx];
      const cast = m.caster(raw);
      if (cast !== null && cast !== '') {
        out[m.destAlias] = cast;
        hasAny = true;
      }
    }

    if (segPairs) {
      for (const [rawK, rawV] of Object.entries(segPairs)) {
        const a = createNormFn([])(rawK);
        if (/^cat_/i.test(a)) continue;
        const info = metaObj.columns?.[rawK];
        const sqlT = String(info?.DataType || 'VARCHAR(255)').toUpperCase();
        const vFinal = normalizeBySqlType(rawV, sqlT, {}) ?? null;
        if (vFinal !== null && vFinal !== '') {
          out[a] = vFinal;
          hasAny = true;
        }
      }
    }

    if (hasAny) {
      out.cat_datasource = source;
      rows2.push(out);
    }

    // RASTREO ESPECÍFICO PARA FECHAS (por fila, sólo si coincide filtro)
    if (hasAny && _matchesFilter(out)) {
      const excelRowNum = r + 1; // 1-based incluyendo encabezado
      const fileWithExt = `${fileBase}.xlsx`;

      for (const [destAlias, meta] of destMap.entries()) {
        if (!/^DATE$/i.test(meta.sqlType)) continue;

        const rawVal = src[meta.srcIdx];
        const parsedVal = out[destAlias] ?? null;

        const freq = Array.isArray(formatFreqByCol) ? (formatFreqByCol[meta.srcIdx] || {}) : {};
        const pickedFmt = meta.pickedFmt || null;
        const orderUsed = meta.order || null;

        const matchedTokens = (rawVal == null || String(rawVal).trim() === '')
          ? []
          : (matchedFormat(meta.sqlType, String(rawVal).trim()) || []);

        const ddmmyyyy = freq['DD-MM-YYYY'] || 0;
        const mmddyyyy = freq['MM-DD-YYYY'] || 0;

        const payload = {
          event: 'DATE_PARSE_TRACE',
          file: fileWithExt,
          excel_row: excelRowNum,
          material_document: out.material_document ?? null,
          alias: destAlias,
          meta_type: meta.sqlType,
          src_header: meta.header,
          raw: rawVal === undefined ? null : rawVal,
          matched_tokens: matchedTokens,
          picked_format_by_col: pickedFmt,
          order_used: orderUsed,
          parsed: parsedVal ?? null,
          col_format_histogram: freq,
          dd_mm_yyyy_count: ddmmyyyy,
          mm_dd_yyyy_count: mmddyyyy
        };

        logger.debug('DATE_TRACE', `Traza de fecha`, null, payload);
      }
    }
  }

  const keyCanon = (repo.__meta__ && repo.__meta__.keyColumns) || [];
  const allDest = [...new Set(Array.from(ramMapping.values()).map(x => x.destAlias))];
  const metaHashCanon = allDest.sort(createColComparator(new Set(keyCanon)));
  const hashCols2     = metaHashCanon;

  const repoForDDL = { __meta__: repo.__meta__, cols: repoColsOut };

  const headerDiag = {
    totalHeaders: headers.length,
    matched: ramMapping.size,
    extrasIgnored: headers.length - ramMapping.size,
    sampleExtras: headers.filter(h => !ramMapping.has(h)).slice(0, 8),
    missingMeta: []
  };

  return {
    rows: rows2,
    rows2,
    metaHashCanon,
    hashCols2,
    segPairs,
    headerDiag,
    repoForDDL,
    ramMapping
  };
}

/* 6. upsert masivo con progreso (reescrita) */
async function upsertData (
  db,
  tblName,
  rows,
  metaHashCanon,
  keyCanon,
  segPairs,
  fileBase,
  source
) {
  const isoFromFile = extractIsoDateFromFileBase(fileBase);
  const dateStr     = isoFromFile || nowIsoUtcSec();
  const segmentId   = segPairs ? Object.values(segPairs).join('|') : '';

  return bulkUpsertSeparated(
    db, tblName, rows, dateStr, fileBase, source,
    metaHashCanon, keyCanon, new Set(), segmentId
  );
}

function _baseAlias(alias) {
  const s = String(alias || '');
  const m = s.match(/^(.*?)(#\d+)?$/);
  return { base: m ? m[1] : s, hasSuffix: !!(m && m[2]) };
}

function splitAliasCorrelative(alias) {
  // Acepta "x#2" o "x2" → base="x", index=2
  const s = String(alias || '');
  const m = s.match(/^(.*?)(?:#(\d+)|(?<=\D)(\d+))?$/);
  const idx = m ? (m[2] || m[3]) : null;
  const base = (idx ? s.slice(0, s.length - idx.length - (m[2] ? 1 : 0)) : s);
  return { base, index: idx ? Number(idx) : 1, hasSuffix: !!idx };
}

function canonicalizeColumns(
  rows,
  nonEmptyAliasesRaw,
  aliasOrder,
  nonEmptyCountByAliasRaw,
  metaHashCanon,
  repo,
  fileBase,
  dbg
) {
  // Esta versión actúa como puente hacia el nuevo flujo.
  // Su firma original se conserva para evitar cambios de llamadas.
  return {
    rows2: rows,          // ya vienen materializadas desde parseRows
    hashCols2: metaHashCanon,
    repoForDDL: { __meta__: repo.__meta__, cols: {} }, // no usado en este flujo
    aliasOrder2: aliasOrder
  };
}

async function computeContentHash(qDest, schema, table) {
  // Nuevo algoritmo: SHA1 de la concatenación (ordenada) de los DISTINCT cat_hash_code (lowercase).
  // Evitamos GROUP_CONCAT por límites; concatenamos en Node.
  const [rows] = await qDest(
    `SELECT DISTINCT LOWER(cat_hash_code) AS h
       FROM \`${schema}\`.\`${table}\`
      WHERE cat_hash_code IS NOT NULL AND cat_hash_code <> ''
      ORDER BY 1`
  );
  const h = crypto.createHash('sha1');
  for (const r of rows || []) h.update(String(r.h || ''));
  return h.digest('hex').slice(0, 8).toLowerCase();
}

module.exports = async function repoInsertLite ({
  file,
  source,
  targetOverride = null,
  skipRename = false
}) {
  if (!file?.toLowerCase?.().endsWith('.xlsx')) throw new Error('file must be .xlsx');
  if (!['CAN', 'CAS'].includes(source)) throw new Error('source must be CAN or CAS');

  const baseDir  = source === 'CAN' ? CAN_BASE_DIR : CAS_BASE_DIR;
  const repoDir  = source === 'CAN' ? CAN_REPO_DIR : CAS_REPO_DIR;
  const excelDir = path.join(baseDir, SAP_EXCEL_FOLDER);
  const metaRoot = path.join(baseDir, 'sap-files', 'meta');
  const fileBase = file.replace(/\.xlsx$/i, '');

  const dbg = (tag, obj) => logger.debug('REPO_DEBUG', tag, null, {
    data: typeof obj === 'string' ? obj : obj
  });

  const sftp = new Sftp();
  let db = null;

  const outcome = {
    repo: null,
    table: null,
    inserted: 0,
    updated: 0,
    skippedNoKey: 0,
    uniqueHashes: 0,
    reason: null,
    rowsInserted: 0,
    rowsUpdated: 0,
    finalTable: null
  };

  const startTime = Date.now();
  logger.info('REPO_START', `Iniciando procesamiento de ${file}`, null, {
    file,
    source,
    targetOverride: targetOverride || 'auto',
    skipRename
  });

  try {
    await sftp.connect(sftpConfig);

    const { tblName, metaObj } = await loadMeta(sftp, metaRoot, fileBase);
    const { repo, keyCanon, repoPath } = await ensureRepo(sftp, repoDir, tblName, metaObj);
    outcome.repo = path.basename(repoPath);

    const parseOut = await parseExcel(sftp, excelDir, file, metaObj);
    if (!parseOut?.grid?.length) { outcome.reason = 'excel_sheet_empty'; return outcome; }

    const { rows2, hashCols2, segPairs, headerDiag, repoForDDL } =
      parseRows(parseOut, repo, metaObj, source, dbg, fileBase);

    if (!rows2.length) {
      outcome.reason = headerDiag.matched ? 'all_rows_empty_after_meta_filter' : 'no_mapped_headers';
      return outcome;
    }

    const segmentId = segPairs ? Object.values(segPairs).join('|') : '';
    rows2.forEach(r => { r.cat_hash_code = computeHash(r, hashCols2, segmentId); });

    db = await getRawConnection();
    await db.query("SET time_zone = '+00:00'");

    let target;
    if (targetOverride) {
      target = targetOverride;
    } else {
      target = await findUniqueTableByPrefix(db, tblName);
      if (!target) {
        target = `${tblName}$00000000`;
        await db.query(`DROP TABLE IF EXISTS \`${target}\``);
      }
    }

    await syncTableDDL(db, repoForDDL, target, dbg, metaObj);

    const metrics = await upsertData(
      db, target, rows2, hashCols2, keyCanon, segPairs, fileBase, source
    );

    outcome.inserted     = metrics.inserted;
    outcome.updated      = metrics.updated;
    outcome.skippedNoKey = 0;
    outcome.uniqueHashes = metrics.uniqueHashes;
    outcome.table        = target;

    if (!skipRename) {
      const [rowsH] = await db.query(
        `SELECT DISTINCT LOWER(cat_hash_code) AS h
           FROM \`${target}\`
          WHERE cat_hash_code IS NOT NULL AND cat_hash_code <> ''
          ORDER BY 1`
      );
      const hasher = crypto.createHash('sha1');
      for (const r of rowsH || []) hasher.update(String(r.h || ''));
      const h8 = hasher.digest('hex').slice(0, 8).toLowerCase();
      const finalName = `${tblName}$${h8}`;

      if (finalName !== target) {
        await db.query(`DROP TABLE IF EXISTS \`${finalName}\``);
        await db.query(`RENAME TABLE \`${target}\` TO \`${finalName}\``);
        outcome.table = finalName;
        outcome.finalTable = finalName;
        logger.info('REPO_RENAME', `Tabla renombrada: ${target} → ${finalName}`, null, {
          workingTable: target,
          finalTable: finalName,
          file
        });
      } else {
        outcome.finalTable = target;
      }
    }
    
    const duration = Date.now() - startTime;
    logger.info('REPO_END', `Procesamiento completado exitosamente`, null, {
      file,
      source,
      table: outcome.table,
      inserted: outcome.inserted,
      updated: outcome.updated,
      uniqueHashes: outcome.uniqueHashes,
      duration: `${(duration / 1000).toFixed(1)}s`
    });

    dbg('RESULT', {
      table: outcome.table,
      excel: file,
      rows: rows2.length,
      inserted: outcome.inserted,
      updatedExisting: outcome.updated,
      skippedNoKey: outcome.skippedNoKey,
      uniqueHashes: outcome.uniqueHashes
    });

    return outcome;
  } finally {
    try { if (db)  await db.release(); } catch {}
    try {          await sftp.end();   } catch {}
  }
};