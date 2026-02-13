// analysisHelpers.js

const SftpClient = require('ssh2-sftp-client');
const fs      = require('fs/promises');
const os      = require('os');
const path    = require('path');
const crypto  = require('crypto');
const Sftp    = require('ssh2-sftp-client');

const { randomUUID } = require('crypto');
const posix = require('path').posix;


/* ──────────────────────────────────────────────────────────────
 * 1. _normalizeBase(raw)
 *    ▸ quita «::$SUF»   y   «_$SUF»  (SUF = letras)
 *    ▸ remueve diacríticos (á → a, é → e, …)
 *    ▸ sanea espacios, mayúsculas y símbolos
 * ──────────────────────────────────────────────────────────── */
function _normalizeBase(raw) {
  return String(raw)
    .normalize('NFD')                   // separa acentos
    .replace(/[\u0300-\u036f]/g, '')    // elimina diacríticos
    .replace(/\.+$/, '')                // quita puntos finales
    .replace(/(::[A-Za-z]+|_\$[A-Za-z]+)$/u, '') // <::XX>  o  _\$xx
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')        // cualquier cosa rara → _
    .replace(/_+/g, '_')                // colapsa múltiples _
    .replace(/^_|_$/g, '');             // quita _ extremos
}

/* ──────────────────────────────────────────────────────────────
 * 2. normHeader(raw [, dupSet])
 *    • Mantiene “_$xx” si ya viene normalizado.
 *    • Convierte «::XX» → «_$xx» solo cuando:
 *         – el nombre base aparece duplicado   ò
 *         – el base está vacío  (columna sin título)
 * ──────────────────────────────────────────────────────────── */
function normHeader(raw, dupSet = null) {
  const txt     = String(raw).trim();
  const base    = _normalizeBase(txt);

  /* — caso 1: ya está normalizado (…_$xx) — */
  const mUnderscore = txt.match(/_\$([A-Za-z]+)$/u);
  if (mUnderscore) {
    const suf = mUnderscore[1].toLowerCase();
    return base ? `${base}_$${suf}` : `_$${suf}`;
  }

  /* — caso 2: sufijo «::XX» — */
  const mColon = txt.match(/::([A-Za-z]+)$/u);
  if (!mColon) return base || 'col_x';     // sin sufijo

  const suf        = mColon[1].toLowerCase();
  const duplicated = dupSet ? dupSet.has(base) : true;   // true → desconozco
  if (!duplicated && base) return base;                  // único → sin sufijo

  return base ? `${base}_$${suf}`                        // duplicado
              : `_$${suf}`;                              // encabezado vacío
}


/* ──────────────────────────────────────────────────────────────
 * 3. createNormFn(headers)
 *    ▸ Detecta duplicados con el nuevo _normalizeBase()
 * ──────────────────────────────────────────────────────────── */
function createNormFn(headers) {
  /* mapa base → recuento */
  const counter = Object.create(null);
  headers.forEach(h => {
    const b = _normalizeBase(h);
    counter[b] = (counter[b] || 0) + 1;
  });

  /* conjunto de bases duplicadas */
  const dupSet = new Set(
    Object.entries(counter)
          .filter(([, n]) => n > 1)
          .map(([b]) => b)
  );

  /* normalizador cerrado sobre dupSet */
  const fn  = h => normHeader(h, dupSet);
  fn.dupSet = dupSet;          // expuesto por comodidad
  return fn;
}

// Opcional: si deseas mover estas constantes a un archivo de configuración aparte.
const EXTENSION_SAMPLE = '.sample';
const DESC_SAMPLE = 'Representative Sample JSON';

// Tamaño máximo para cada parte del sample (ajusta según tus necesidades)
const MAX_SAMPLE_PART_CHARACTERS = 10000;

/* ──────────────────────────────────────────────────────────────
 * safeSftpDownload(remoteDir, fileName, cfg?)
 *     ▸ abre una conexión temporal usando cfg (sftpConfig por defecto)
 *     ▸ devuelve un Buffer con el fichero
 *     ▸ la conexión se cierra siempre (finally)
 * ──────────────────────────────────────────────────────────── */
async function safeSftpDownload (remoteDir, fileName, cfg = sftpConfig) {
  const remotePath = posix.join(remoteDir, fileName);
  const sftp = new SftpClient();
  try {
    await sftp.connect(cfg);
    return await sftp.get(remotePath);
  } finally {
    await sftp.end().catch(() => {});
  }
}

async function safeSftpUpload (sftp, remotePath, buf) {
  const dir        = posix.dirname(remotePath);
  const remoteTmp  = `${remotePath}.tmp-${crypto.randomUUID()}`;

  try {
    /* 1 ▸ asegurar directorio remoto */
    await sftp.mkdir(dir, true).catch(() => { /* ya existía */ });

    /* 2 ▸ subir al temporal (put soporta Buffer) */
    await sftp.put(buf, remoteTmp);

    /* 3 ▸ eliminar destino anterior (si lo hay) y renombrar */
    await sftp.delete(remotePath).catch(() => {});
    await sftp.rename(remoteTmp, remotePath);
  } catch (err) {
    /* si algo falla, borra el tmp para no dejar basura */
    await sftp.delete(remoteTmp).catch(() => {});
    const e = new Error(err.message);
    e.code  = err.code ?? err.status;
    e.name  = 'SafeSftpUploadError';
    throw e;
  }
}

/**
 * Elimina propiedades con valor null, undefined o '' de un objeto, recursivamente.
 *
 * @param {any} obj - Objeto o valor a limpiar
 * @returns {any} Mismo tipo de dato, sin propiedades vacías
 */
function removeEmptyAttributes(obj) {
  if (Array.isArray(obj)) {
    return obj
      .map(removeEmptyAttributes)
      .filter(item => item !== null && item !== undefined && item !== '');
  } else if (obj !== null && typeof obj === 'object') {
    const newObj = {};
    Object.keys(obj).forEach(key => {
      const value = removeEmptyAttributes(obj[key]);
      if (value !== null && value !== undefined && value !== '') {
        newObj[key] = value;
      }
    });
    return newObj;
  }
  return obj;
}

/**
 * Quita la sección 'correlations' y candidateDetails para el .egsj,
 * así como otros detalles de frecuencias innecesarios en lengthGroups y ungroupable.
 *
 * @param {object} analysis - Estructura completa devuelta por analyzeExcelFile
 * @returns {object} Objeto clonado sin correlaciones ni detalles superfluos
 */
function stripDetailAttributes(analysis) {
  const cloned = JSON.parse(JSON.stringify(analysis));
  if (cloned.correlations) {
    delete cloned.correlations;
  }
  if (cloned.columns) {
    for (const col in cloned.columns) {
      const column = cloned.columns[col];
      if (Array.isArray(column.lengthGroups)) {
        column.lengthGroups = column.lengthGroups.map(group => {
          delete group.frequencySingles;
          delete group.frequencyRanges;
          delete group.uniquesValues;
          delete group.valueRanges;
          delete group.valueSingles;
          delete group.candidateDetails;
          return group;
        });
      }
      if (Array.isArray(column.ungroupable)) {
        column.ungroupable = column.ungroupable.map(group => {
          delete group.frequencySingles;
          delete group.frequencyRanges;
          delete group.uniquesValues;
          delete group.valueRanges;
          delete group.valueSingles;
          delete group.candidateDetails;
          return group;
        });
      }
    }
  }
  return cloned;
}

/**
 * Genera un pequeño conjunto de estadísticas y una muestra de los valores más frecuentes,
 * en función del uso principal del grupo (usage).
 *
 * @param {object} group - Estructura con possibleUses, frequencySingles, etc.
 * @returns {object} stats, sample y possibleUses
 */
function generateGroupStatsAndSampleFromGroup(group) {
  const usage = group.possibleUses[0];
  if (usage === 'Empty') {
    return { stats: {}, sample: [], possibleUses: group.possibleUses };
  }

  let candidateValues = [];
  let stats = { totalCount: group.totalCount };
  const shuffle = arr => arr.sort(() => 0.5 - Math.random());

  if (usage === 'FreeText') {
    // Tomar keys de frequencySingles y uniquesValues, escoger 10 al azar
    if (group.frequencySingles && typeof group.frequencySingles === 'object') {
      candidateValues = candidateValues.concat(Object.keys(group.frequencySingles));
    }
    if (Array.isArray(group.uniquesValues)) {
      candidateValues = candidateValues.concat(group.uniquesValues);
    }
    candidateValues = Array.from(new Set(candidateValues));
    candidateValues = shuffle(candidateValues).slice(0, 10);
    stats.ValuesStats = group.ValuesStats || {};
  } else if (usage === 'NumericCode' || usage === 'DecimalValue' || usage === 'IntegerValue') {
    // Tomar 10 más comunes
    if (group.frequencySingles && typeof group.frequencySingles === 'object') {
      candidateValues = Object.entries(group.frequencySingles)
        .sort((a, b) => parseInt(b[1]) - parseInt(a[1]))
        .map(entry => entry[0])
        .slice(0, 10);
    }
    stats.ValuesStats = group.ValuesStats || {};
  } else {
    // Otros tipos
    if (group.frequencySingles && typeof group.frequencySingles === 'object') {
      candidateValues = Object.entries(group.frequencySingles)
        .sort((a, b) => parseInt(b[1]) - parseInt(a[1]))
        .map(entry => entry[0])
        .slice(0, 10);
    }
    stats.distinct = Array.isArray(group.uniquesValues)
      ? group.uniquesValues.length
      : 0;
    stats.ValuesStats = group.ValuesStats || {};
  }

  return { stats, sample: candidateValues, possibleUses: group.possibleUses };
}

/**
 * Genera el objeto "sample" para cada columna, reemplazando lengthGroups y ungroupable
 * con la salida de generateGroupStatsAndSampleFromGroup.
 *
 * @param {object} analysis - Estructura devuelta por analyzeExcelFile (u otra similar)
 * @returns {object} Clon modificado
 */
function generateSampleAnalysis(analysis) {
  const cloned = JSON.parse(JSON.stringify(analysis));
  if (cloned.columns) {
    for (const col in cloned.columns) {
      const column = cloned.columns[col];
      if (Array.isArray(column.lengthGroups)) {
        column.lengthGroups = column.lengthGroups.map(group =>
          generateGroupStatsAndSampleFromGroup(group)
        );
      }
      if (Array.isArray(column.ungroupable)) {
        column.ungroupable = column.ungroupable.map(group =>
          generateGroupStatsAndSampleFromGroup(group)
        );
      }
    }
  }
  return cloned;
}

/**
 * Subdivide el "sample" en partes para no sobrepasar MAX_SAMPLE_PART_CHARACTERS.
 * Se basa en fixedKeys (keyColumns, codeStandardCorrelations, freeTextCorrelations) + columnas dinámicas.
 *
 * @param {object} sampleObj - Objeto devuelto por generateSampleAnalysis
 * @param {string} classInfo - Valor extra a incrustar en __meta__
 * @param {string} tcode - Valor extra a incrustar en __meta__
 * @param {string} layout - Valor extra a incrustar en __meta__
 * @returns {object[]} Array de partes
 */
function splitSampleIntoParts(sampleObj, classInfo, tcode, layout) {
  const fixedKeys = new Set();
  if (sampleObj.keyColumns && Array.isArray(sampleObj.keyColumns)) {
    sampleObj.keyColumns.forEach(col => fixedKeys.add(col));
  }
  if (sampleObj.codeStandardCorrelations && Array.isArray(sampleObj.codeStandardCorrelations)) {
    sampleObj.codeStandardCorrelations.forEach(corr => {
      if (corr.codeColumn) fixedKeys.add(corr.codeColumn);
    });
  }
  if (sampleObj.freeTextCorrelations && Array.isArray(sampleObj.freeTextCorrelations)) {
    sampleObj.freeTextCorrelations.forEach(corr => {
      if (corr.freeTextColumn) fixedKeys.add(corr.freeTextColumn);
    });
  }

  const allColumns = sampleObj.columns || {};
  const fixedColumns = {};
  for (const key of fixedKeys) {
    if (allColumns[key] !== undefined) {
      fixedColumns[key] = allColumns[key];
    }
  }

  const dynamicColumnKeys = Object.keys(allColumns).filter(k => !fixedKeys.has(k));
  const parts = [];
  let currentPartColumns = { ...fixedColumns };

  for (const colKey of dynamicColumnKeys) {
    const candidateColumns = { ...currentPartColumns, [colKey]: allColumns[colKey] };
    const candidatePart = {
      keyColumns: sampleObj.keyColumns,
      codeStandardCorrelations: sampleObj.codeStandardCorrelations,
      freeTextCorrelations: sampleObj.freeTextCorrelations,
      columns: candidateColumns
    };
    const candidateStr = JSON.stringify(candidatePart);

    if (candidateStr.length <= MAX_SAMPLE_PART_CHARACTERS) {
      currentPartColumns[colKey] = allColumns[colKey];
    } else {
      parts.push(currentPartColumns);
      currentPartColumns = { ...fixedColumns, [colKey]: allColumns[colKey] };
    }
  }
  if (Object.keys(currentPartColumns).length > 0) {
    parts.push(currentPartColumns);
  }

  return parts.map((cols, index) => {
    const partObj = {
      __meta__: {
        description: DESC_SAMPLE,
        extension: EXTENSION_SAMPLE,
        generatedAt: sampleObj.__meta__ ? sampleObj.__meta__.generatedAt : new Date().toISOString(),
        part: index + 1,
        totalParts: parts.length,
        classInfo,
        tcode,
        layout
      },
      keyColumns: sampleObj.keyColumns,
      codeStandardCorrelations: sampleObj.codeStandardCorrelations,
      freeTextCorrelations: sampleObj.freeTextCorrelations,
      columns: cols
    };
    return removeEmptyAttributes(partObj);
  });
}

/* ════════════════════════════════════════════════════════════════ */
/* ▼ utilidades comunes al flujo .knfo → .bo → tablas MariaDB ▼    */
/* ---------------------------------------------------------------- */
const SLACK = 0.25;
const VC    = [5, 25, 50, 100, 250];

const PRI      = ['VC', 'DE', 'BI', 'IN', 'TI', 'CH', 'DT'];

const canon = s => s.replace(/::[^:]+$/u, '').trim();  // «abc::BB» → «abc»

/* abrevia dtStructCode, devuelve {withDash,noDash} */
// function abbrevDtStruct(code) {
//   const body  = code.replace(/^\d+>/, '');
//   const parts = body.split('-').map(tok => {
//     const pk = tok.startsWith('PK$'); if (pk) tok = tok.slice(3);
//     const m  = tok.match(/::\[(\d+)]$/);       const rep = m ? +m[1] : 1;
//     if (m) tok = tok.slice(0, tok.indexOf('::'));
//     const [, base = '', size = ''] = tok.match(/^([A-Z]+)(?:\((\d+)\))?$/) || [];
//     const ab = base === 'VARCHAR' ? `VC${size}` : (SQL2ABBR[base] || 'UN');
//     return `${pk ? 'K' : ''}${rep}${ab}`;
//   });
//   return { withDash: parts.join('-'), noDash: parts.join('') };
// }

/* fusión permisiva de abreviaturas de tipo */
function mergeTypes(a, b) {
  if (a === b) return a;
  if (/^VC/.test(a) && /^VC/.test(b)) return +a.slice(2) > +b.slice(2) ? a : b;
  const p = x => PRI.findIndex(t => x.startsWith(t));
  return p(a) < p(b) ? a : b;
}

/* ───────── Etapa 1 ─ encabezado y tipo exactos ───────── */
function exactHeaderExactType(knCols, bo, normHdr) {
  const handled = [], pending = [];
  const dup  = new Set(), seen = new Set();

  knCols.forEach(([raw]) => {
    const k = normHdr(raw);
    if (seen.has(k)) dup.add(k); else seen.add(k);
  });

  knCols.forEach(([raw, col]) => {
    const key  = normHdr(raw);
    const type = col.DataType;

    if (dup.has(key)) { pending.push([raw, col]); return; }

    if (!bo.cols[key]) {
      bo.cols[key] = { type, headers: [raw], top: [] };
      handled.push(raw);
      return;
    }

    if (bo.cols[key].type === type) {
      bo.cols[key].headers ??= [];
      bo.cols[key].headers.push(raw);
      handled.push(raw);
    } else pending.push([raw, col]);
  });
  return { handled, pending };
}

/* ───────── Etapa 2 ─ tipo absorbido ───────── */
function exactHeaderAbsorbType(cols, bo, normHdr, absorbs) {
  const handled = [], pending = [];

  cols.forEach(([raw, col]) => {
    const key  = normHdr(raw);
    const type = col.DataType;

    if (!bo.cols[key]) {
      bo.cols[key] = { type, headers: [raw], top: [] };
      handled.push(raw);
      return;
    }

    if (absorbs(bo.cols[key].type, type)) {
      bo.cols[key].headers.push(raw);
      bo.cols[key].type = mergeTypes(bo.cols[key].type, type);
      handled.push(raw);
    } else pending.push([raw, col]);
  });
  return { handled, pending };
}

/* ───────── Etapa 3 ─ similitud de valores ───────── */
function valueSimilarityMerge(cols, bo, normHdr, topFn, simFn) {
  const handled = [], pending = [];
  const globalVals = new Set();
  Object.values(bo.cols).forEach(c => (c.top || []).forEach(o => globalVals.add(o.v)));

  cols.forEach(([raw, col]) => {
    const topNew = topFn(col);

    if (Object.keys(bo.cols).length === 0) {           // .bo vacío
      const hdr = normHdr(raw);
      bo.cols[hdr] = { type: col.DataType, headers: [raw], top: topNew };
      handled.push(raw); return;
    }

    let bestHdr = null, bestSc = 0;
    for (const [hdr, bcol] of Object.entries(bo.cols)) {
      const sc = simFn(topNew, bcol.top || []);
      if (sc > bestSc) { bestSc = sc; bestHdr = hdr; }
    }

    if (bestHdr && bestSc > 0) {
      bo.cols[bestHdr].headers.push(raw);
      bo.cols[bestHdr].top = mergeTop(bo.cols[bestHdr].top || [], topNew);
      handled.push(raw);
    } else {
      const exclusives = topNew
        .filter(o => !globalVals.has(o.v))
        .slice(0, 3)
        .map(o => o.v.replace(/::.*$/, '').replace(/\s+/g, '_'));

      const hdr = exclusives.length
        ? `${normHdr(raw)}_${exclusives.join('_')}`
        : normHdr(raw);

      bo.cols[hdr] = { type: col.DataType, headers: [raw], top: topNew };
      exclusives.forEach(v => globalVals.add(v));
      handled.push(raw);
    }
  });

  /* lo que quedó sin manejar → pending */
  const handledSet = new Set(handled);
  cols.forEach(([raw]) => { if (!handledSet.has(raw)) pending.push([raw]); });

  return { handled, pending };

  function mergeTop(a, b) {
    const mp = new Map(a.map(o => [o.v, o.p]));
    b.forEach(o => {
      const p = mp.get(o.v);
      mp.set(o.v, p ? (p + o.p) / 2 : o.p / 2);
    });
    return [...mp.entries()].map(([v, p]) => ({ v, p }))
             .sort((x, y) => y.p - x.p).slice(0, 10);
  }
}

/**
 * buildTableDDL(repo)
 *   ▸ Devuelve { tbl, create, alter } con la DDL necesaria.
 *   ▸ Las keyColumns SOLO generan un índice NO-UNIQUE de apoyo
 *     (se elimina la restricción UNIQUE física).
 */
function buildTableDDL(repo) {
  /* ─── utilidades internas ─────────────────────────────────── */
  const hash8 = s =>
    crypto.createHash('sha256')
          .update(String(s))
          .digest('base64url')
          .slice(0, 8);

  const ABBR2SQL = {
    IN: 'INT',
    BI: 'BIGINT',
    TI: 'TINYINT(1)',
    CH: 'CHAR(1)',
    DE: 'DECIMAL(38,10)',
    DT: 'DATETIME',
  };

  const resolveType = raw => {
    if (!raw) return null;
    let pk = false;
    if (raw.startsWith('K')) {
      pk  = true;
      raw = raw.slice(1);
    }
    if (/^VC\d+$/i.test(raw)) {
      return { sql: `VARCHAR(${raw.slice(2)})`, pk };
    }
    const ab = ABBR2SQL[raw.toUpperCase()];
    if (ab)                return { sql: ab, pk };
    if (/^(?:INT|BIGINT|TINYINT\(1\)|CHAR\(1\)|DECIMAL\(38,10\)|DATETIME|VARCHAR\(\d+\))$/i.test(raw))
                           return { sql: raw.toUpperCase(), pk };
    return null;
  };

  const idxName = arr =>
    ('idx_' + arr.join('_')).toLowerCase().slice(0, 60);

  /* ─── Nombre de la tabla a partir del tcode y dtStruct ────── */
  const tbl = `${repo.__meta__.tcode}$${hash8(repo.__meta__.abrDtStruct.noDash)}`;

  /* ─── Columnas de usuario ─────────────────────────────────── */
  const pkCols    = [];
  const otherCols = [];

  for (const [hdr, def] of Object.entries(repo.cols)) {
    if (/^cat_/i.test(hdr)) continue;               // columnas de control

    const m = resolveType(def.type);
    if (!m) continue;

    const ddl = `\`${hdr}\` ${m.sql}`;
    if (m.pk) pkCols.push({ hdr, ddl });
    else      otherCols.push({ hdr, ddl });
  }

  /* ─── Columnas de control ─────────────────────────────────── */
  const controlDDL = [
    '`cat_datasource`   CHAR(3)         NOT NULL',
    '`cat_object_pid`  BIGINT UNSIGNED NOT NULL',
    '`cat_hash_code`   CHAR(64)        NOT NULL PRIMARY KEY',
    '`cat_data_date`   JSON            NOT NULL',
    '`cat_source_files` JSON           NOT NULL',
  ];

  /* ─── Índices adicionales ─────────────────────────────────── */

  /* keyColumns → índice normal para acelerar búsquedas */
  const logicalKeyCols = Array.isArray(repo.__meta__.keyColumns)
    ? repo.__meta__.keyColumns
    : [];

  /* directivas explícitas */
  const dir          = repo.__meta__.indexDirectives ?? { unique: [], nonUnique: [] };
  const nonUniqArrs  = new Set();

  [...dir.unique, ...dir.nonUnique].forEach(raw => {
    const arr = Array.isArray(raw) ? raw : [raw];
    nonUniqArrs.add(JSON.stringify(arr));
  });

  /* fallback automático sobre keyColumns (si no hay directivas) */
  if (!repo.__meta__.indexDirectives && logicalKeyCols.length) {
    nonUniqArrs.add(JSON.stringify(logicalKeyCols));
  }

  /* índices automáticos sobre “...code” y columnas de control */
  if (!repo.__meta__.indexDirectives) {
    otherCols.forEach(c => {
      if (/code$/i.test(c.hdr)) nonUniqArrs.add(JSON.stringify([c.hdr]));
    });
    ['cat_datasource', 'cat_data_date', 'cat_source_files', 'cat_object_pid']
      .forEach(c => nonUniqArrs.add(JSON.stringify([c])));
  }

  const nonUnique = [...nonUniqArrs].map(JSON.parse);

  /* ─── Sentencia CREATE ────────────────────────────────────── */
  const createBody = [
    ...pkCols.map(c => c.ddl),
    ...otherCols.map(c => c.ddl),
    ...controlDDL,

    /* índice NO-UNIQUE para keyColumns */
    ...(logicalKeyCols.length
        ? [`KEY \`${idxName(['ix', ...logicalKeyCols])}\` (${
             logicalKeyCols.map(c => `\`${c}\``).join(',')
           })`]
        : []),

    /* otros índices (no-unique) */
    ...nonUnique.map(arr =>
      `KEY \`${idxName(arr)}\` (${arr.map(c => `\`${c}\``).join(',')})`
    ),
  ];

  const create = `CREATE TABLE IF NOT EXISTS \`${tbl}\` (\n  ${
    createBody.join(',\n  ')
  }\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;

  /* ─── Sentencias ALTER (para sincronizar tablas existentes) ─ */
  const alter = [
    ...pkCols.map(c =>
      `ALTER TABLE \`${tbl}\` ADD COLUMN IF NOT EXISTS ${c.ddl};`
    ),
    ...otherCols.map(c =>
      `ALTER TABLE \`${tbl}\` ADD COLUMN IF NOT EXISTS ${c.ddl};`
    ),
    ...controlDDL.map(ddl =>
      `ALTER TABLE \`${tbl}\` ADD COLUMN IF NOT EXISTS ${ddl};`
    ),

    /* índice NO-UNIQUE para keyColumns */
    ...(logicalKeyCols.length
        ? [`ALTER TABLE \`${tbl}\` ADD INDEX IF NOT EXISTS \`${
             idxName(['ix', ...logicalKeyCols])
           }\` (${logicalKeyCols.map(c => `\`${c}\``).join(',')});`]
        : []),

    /* otros índices no-unique */
    ...nonUnique.map(arr =>
      `ALTER TABLE \`${tbl}\` ADD INDEX IF NOT EXISTS \`${idxName(arr)}\` (${
        arr.map(c => `\`${c}\``).join(',')
      });`
    ),
  ];

  return { tbl, create, alter };
}

/* ───────── helpers para inserción de datos ───────── */
const ExcelJS = require('exceljs');
const mysql2  = require('mysql2');   // solo para mysql2.escape

/**
 * Convierte un índice 1-based en letra(s) de columna Excel (1 → A, 27 → AA).
 */
function colIndexToLetter(index) {
  let s = '';
  while (index > 0) {
    const m = (index - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    index = Math.floor((index - 1) / 26);
  }
  return s;
}


/*********************************************************************
 * ↑ utilidades existentes
 * ───────────────────────────────────────────────────────────────────
 * ↓ NUEVO  – inserción por lotes variable
 *********************************************************************/

/**
 * Estima los bytes adicionales que añade una fila dentro del VALUES ().
 * - No usa precisión milimétrica; basta con no sobrepasar max_allowed_packet.
 */
function estimateRowSize(row, colNames) {
  let size = 4;                               // "()," + comas
  for (const col of colNames) {
    const v  = row[col] === undefined ? 'NULL' : mysql2.escape(row[col]);
    size    += v.length + 1;                  // valor + coma
  }
  return size;
}

function buildMultiInsertSQL(table, rows, colNames) {
  const colList   = colNames.map(c => `\`${c}\``).join(',');
  const dupUpdate = colNames
    .filter(c => !c.startsWith('cat_object_pid'))
    .map(c => `\`${c}\`=VALUES(\`${c}\`)`)
    .join(',');

  const valuesList = rows.map(r => {
    const vals = colNames.map(c =>
      r[c] === undefined ? 'NULL' : mysql2.escape(r[c])
    ).join(',');
    return `(${vals})`;
  }).join(',');

  return `INSERT INTO \`${table}\` (${colList}) VALUES ${valuesList}` +
         (dupUpdate ? ` ON DUPLICATE KEY UPDATE ${dupUpdate}` : '');
}

/* Reglas de absorción de tipos */
function absorbs(a, b) {
  return (
    a === b ||                                 // mismo tipo
    (/^VC\d+$/i.test(a) && /^VC\d+$/i.test(b)  // VC255 absorbe VC50
      && +a.slice(2) >= +b.slice(2)) ||
    (a === 'BI' && b === 'IN')                 // BIGINT absorbe INT
  );
}

function createColComparator(uniqueSet = new Set()) {
  const rank = c =>
    uniqueSet.has(c)            ? 0 :
    c.startsWith('_')           ? 2 :
    /^cat_/i.test(c)            ? 3 : 1;

  return (a, b) => {
    const rA = rank(a), rB = rank(b);
    return rA === rB ? a.localeCompare(b) : rA - rB;
  };
}

/* ════════════════════════════════════════════════════════════════ */
module.exports = {
  /* ya exportados previamente */
  safeSftpDownload,
  removeEmptyAttributes,
  stripDetailAttributes,
  generateSampleAnalysis,
  splitSampleIntoParts,
  generateGroupStatsAndSampleFromGroup,
  MAX_SAMPLE_PART_CHARACTERS,
  DESC_SAMPLE,
  EXTENSION_SAMPLE,

  /* nuevos utilitarios */
  canon,
  colIndexToLetter,
  exactHeaderExactType,
  exactHeaderAbsorbType,
  valueSimilarityMerge,      
  safeSftpUpload, 
  normHeader,
  normHdr: normHeader,
  createNormFn,
  mergeTypes,
  absorbs,
  createColComparator
};