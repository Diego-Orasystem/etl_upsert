/* scanProcessingState.js */
'use strict';

/**
 * Escaneo masivo del estado de procesamiento (xlsx/knfo/meta/upsert)
 * - Case-insensitive en todo
 * - Deduplicación y limpieza de meta/*
 * - Check de upsert por tabla en BD
 * - Impresión de resúmenes SOLO si hay cambios (hash de estado)
 * - Mensaje “no se han detectado cambios” con frecuencia independiente
 */

const { EventEmitter } = require('events');
EventEmitter.defaultMaxListeners = Math.max(50, EventEmitter.defaultMaxListeners || 10);

const path = require('path').posix;
const crypto = require('crypto');
const SftpClient = require('ssh2-sftp-client');
const fs = require('fs').promises;

const { sftpConfig, CAN_BASE_DIR, CAS_BASE_DIR } = require('./sftpConfig');
const { getRawConnection } = require('./dbMariaService');

/* ───────── CONFIG (env) ───────── */
const CTX_LIST            = (process.env.CTX_LIST || 'CAN,CAS').split(',').map(s => s.trim()).filter(Boolean);
const SFTP_TIMEOUT_MS     = Number(process.env.SFTP_TIMEOUT_MS || 30_000);
const DB_PARALLEL         = Number(process.env.DB_PARALLEL || 6);      // checks de tablas simultáneos
const DB_CHUNK            = Number(process.env.DB_CHUNK || 200);       // columnas por SELECT
const PATTERNS            = (process.env.TCODE_PATTERNS
                           ? process.env.TCODE_PATTERNS.split(',').map(s => s.trim()).filter(Boolean)
                           : [
                               'MB51','ZMMREPO','ME5A','S_P99_41000062','ME2L','ZMMR_SQVI_BUS_RAPIDA',
                               'KOB1','CJI3','KSB1','ZFIR_STATSLOAD','CN41N','ZRPT_PS_PROJECT','IW49N',
                               'LEK2DAT_FORECAST','LEK2DAT_STRUCTURE_EE','LEK2DAT_STRUCTURE_CC',
                               'LEK2DAT_STRUCTURE_CCEE','LEK2DAT_STRUCTURE_ACC',
                             ]);
/* Frecuencias */
const SCAN_INTERVAL_MS    = Number(process.env.SCAN_PROCESSING_SCAN_MS || 60_000);      // cada cuánto escanear masivo
const NOCHANGE_NOTIFY_MS  = Number(process.env.SCAN_PROCESSING_NOCHANGE_MS || 10 * 60_000); // cada cuánto avisar "sin cambios"

/* ───────── File Monitor JSON paths ───────── */
const FILE_MONITOR_DATA_DIR = process.env.FILE_MONITOR_DATA_DIR || '/home/fits/file-monitor/data';
const FILES_XLSX_JSON = path.join(FILE_MONITOR_DATA_DIR, 'files_xlsx.json');
const FILES_KNFO_JSON = path.join(FILE_MONITOR_DATA_DIR, 'files_knfo.json');
const FILES_META_JSON = path.join(FILE_MONITOR_DATA_DIR, 'files_meta.json');

/* ───────── Helpers ───────── */
const ts = () => new Date().toISOString();
const upper = (s) => String(s || '').toUpperCase();
const lower = (s) => String(s || '').toLowerCase();
const fileBase = (fname) => fname.replace(/\.(xlsx|knfo|meta)$/i, '');
const isXlsx = (name) => /\.xlsx$/i.test(name);
const isMeta = (name) => /\.meta$/i.test(name);
const isKnfo = (name) => /\.knfo$/i.test(name);
const baseDirOf = (ctx) => (ctx === 'CAN' ? CAN_BASE_DIR : CAS_BASE_DIR);
const ctxPaths = (ctx) => {
  const baseDir = baseDirOf(ctx);
  return {
    excelDir: path.join(baseDir, 'sap-files', 'excel'),
    metaRoot: path.join(baseDir, 'sap-files', 'meta', 'meta'),
    knfoDir : path.join(baseDir, 'sap-files', 'meta', 'knfo'),
  };
};
const matchTcode = (name) => {
  const up = upper(name);
  for (const p of PATTERNS) {
    if (up.includes(upper(p))) return p;
  }
  return 'OTHER';
};
const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT ${label} (${ms}ms)`)), ms)),
]);

/* ───────── SFTP utils ───────── */
async function newSftp() {
  const sftp = new SftpClient();
  try { sftp.setMaxListeners(0); } catch {}
  await withTimeout(sftp.connect(sftpConfig), SFTP_TIMEOUT_MS, 'sftp.connect');
  try { if (sftp.client && sftp.client.setMaxListeners) sftp.client.setMaxListeners(0); } catch {}
  return sftp;
}
async function safeList(sftp, dir) {
  try { return await withTimeout(sftp.list(dir), SFTP_TIMEOUT_MS, `sftp.list(${dir})`); }
  catch (e) {
    if (/No such file|does not exist|not found/i.test(e?.message || '')) return [];
    throw e;
  }
}

/* ───────── File Monitor JSON readers ───────── */
async function readFileMonitorJson(jsonPath) {
  // Los archivos JSON del file-monitor están en el servidor SFTP 10.4.0.2
  // Intentar leer desde SFTP primero
  let sftp = null;
  try {
    sftp = await newSftp();
    // La ruta ya es correcta: /home/fits/file-monitor/data/files_*.json
    const sftpPath = jsonPath;
    
    try {
      const content = await withTimeout(sftp.get(sftpPath), SFTP_TIMEOUT_MS, `sftp.get(${sftpPath})`);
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
        // No mostrar warning si el archivo simplemente no existe (comportamiento normal)
        if (localError.code !== 'ENOENT' && !sftpError.message?.includes('No such file')) {
          console.warn(`[${ts()}] Error leyendo JSON desde SFTP ${sftpPath}: ${sftpError.message}`);
        }
        return {};
      }
    }
  } catch (e) {
    if (sftp) try { await sftp.end(); } catch {}
    // Fallback a lectura local si SFTP no está disponible
    try {
      const content = await fs.readFile(jsonPath, 'utf8');
      return JSON.parse(content);
    } catch (localError) {
      // No mostrar warning si el archivo no existe (comportamiento normal)
      if (localError.code !== 'ENOENT') {
        console.error(`[${ts()}] Error leyendo ${jsonPath}: ${localError.message}`);
      }
      return {};
    }
  }
}

/**
 * Filtra archivos del File Monitor por contexto (CAN/CAS) basándose en la ruta
 */
function filterByContext(filesJson, ctx, expectedBaseDir) {
  const filtered = {};
  const ctxLower = lower(ctx);
  const baseDirLower = lower(expectedBaseDir);
  
  for (const [rutaCompleta, info] of Object.entries(filesJson)) {
    if (!info || typeof info !== 'object') continue;
    
    const rutaLower = lower(rutaCompleta);
    const rutaRelativa = lower(info.ruta_relativa || '');
    
    // Filtrar por contexto: debe contener /can/ o /cas/ en la ruta
    // Verificar tanto en ruta completa como relativa
    const hasContext = rutaLower.includes('/can/') || rutaLower.includes('/cas/') ||
                       rutaRelativa.includes('/can/') || rutaRelativa.includes('/cas/');
    
    if (ctxLower === 'can' && !rutaLower.includes('/can/') && !rutaRelativa.includes('/can/')) continue;
    if (ctxLower === 'cas' && !rutaLower.includes('/cas/') && !rutaRelativa.includes('/cas/')) continue;
    
    // Verificar que la ruta esté dentro del directorio base esperado o en lek-files-dev
    // El File Monitor puede usar /home/fits/lek-files-dev en lugar de las rutas base del SFTP
    const inLekFiles = rutaLower.includes('/lek-files-dev/');
    const inBaseDir = baseDirLower && rutaLower.includes(baseDirLower);
    
    if (!inLekFiles && !inBaseDir) continue;
    
    filtered[rutaCompleta] = info;
  }
  
  return filtered;
}

/**
 * Convierte archivos del File Monitor JSON a formato compatible con safeList
 */
function fileMonitorJsonToList(filesJson, extensionFilter) {
  const list = [];
  
  for (const [rutaCompleta, info] of Object.entries(filesJson)) {
    if (!info || typeof info !== 'object') continue;
    
    const nombre = info.nombre || path.basename(rutaCompleta);
    const extension = info.extension || path.extname(nombre);
    
    // Filtrar por extensión
    if (extensionFilter) {
      const extLower = lower(extension);
      if (extensionFilter === '.xlsx' && extLower !== '.xlsx') continue;
      if (extensionFilter === '.knfo' && extLower !== '.knfo') continue;
      if (extensionFilter === '.meta' && extLower !== '.meta') continue;
    }
    
    list.push({
      name: nombre,
      type: '-', // archivo regular
      size: info.tamaño || 0,
      modifyTime: info.fecha_modificacion || info.fecha_creacion || new Date().toISOString(),
      accessTime: info.fecha_creacion || new Date().toISOString(),
      rights: { user: 'r', group: 'r', other: 'r' },
      owner: null,
      group: null,
      // Metadata adicional del File Monitor
      _fileMonitorInfo: info
    });
  }
  
  return list;
}

async function checkTableUpserts(tableBase, bases /* names SIN extensión */, presentCollector /* Set<string lower> */) {
  const cx = await getRawConnection();
  try {
    // 1) Listar tablas candidatas: base y base$hash
    const [trows] = await cx.query(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND (table_name = ?
               OR table_name LIKE CONCAT(?, '$%'))`,
      [tableBase, tableBase]
    );
    const candidates = (trows || []).map(r => String(r.table_name));

    // Si no hay ninguna tabla física que coincida, todo queda "missing"
    if (!candidates.length || !bases.length) {
      return { present: new Set(), missing: new Set(bases.map(b => String(b).toLowerCase())) };
    }

    // 2) Preparar acumuladores
    const present = new Set();            // bases (lower) que aparecen en cualquier tabla candidata
    const missing = new Set(bases.map(b => String(b).toLowerCase())); // inicial: todas missing

    // 3) Consultar por chunks en CADA tabla candidata y acumular presencia por base
    const DB_CHUNK = 200;
    const escJsonKey = (k) => String(k).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    for (const tname of candidates) {
      for (let i = 0; i < bases.length; i += DB_CHUNK) {
        const chunk = bases.slice(i, i + DB_CHUNK);

        const colsSql = chunk.map(b => {
        const alias = String(b).replace(/`/g, '``');        // alias seguro
        const withDL  = `$.\"${escJsonKey(b)}\"`;
        const noDL    = `$.\"${escJsonKey(String(b).replace(/-DownloadOn-.+$/,''))}\"`;
        return `MAX(GREATEST(
          JSON_CONTAINS_PATH(cat_source_files,'one','${withDL}'),
          JSON_CONTAINS_PATH(cat_source_files,'one','${noDL}')
        )) AS \`${alias}\``;
        }).join(', ');

        const [rows] = await cx.query(`SELECT ${colsSql} FROM \`${tname}\``);
        const row = rows?.[0] || {};

        for (const b of chunk) {
          const alias = String(b).replace(/`/g, '``');
          if (Number(row[alias]) === 1) {
            const bLower = String(b).toLowerCase();
            present.add(bLower);
            missing.delete(bLower);
            presentCollector.add(bLower);
          }
        }
      }
    }

    return { present, missing };
  } finally {
    cx.release();
  }
}

/* ───────── Niveles de escaneo ───────── */
function normalizeLevels(levels) {
  const def = ['knfo','meta','upsert'];
  const set = new Set((Array.isArray(levels) && levels.length ? levels : def).map(s => s.toLowerCase()));
  const out = [];
  if (set.has('knfo')) out.push('knfo');
  if (set.has('meta')) out.push('meta');
  if (set.has('upsert')) out.push('upsert');
  return out;
}

/* ───────── Estado global para detección de cambios ───────── */
let gLastHash = null;
let gLastChangeAt = 0;
let gLastNoChangeNotifiedAt = 0;

/* ───────── Hash del estado ───────── */
function computeStateHash(items) {
  // Hash determinístico solo con datos lógicos (sin tamaños/mtimes).
  const lines = items
    .map(it => `${it.ctx}|${it.baseLower}|k:${it.hasKnfo?1:0}|m:${it.hasMeta?1:0}|t:${it.table||''}|u:${it.upsertOk?1:0}`)
    .sort();
  return crypto.createHash('sha1').update(lines.join('\n')).digest('hex');
}

/* ───────── Escaneo por CTX ───────── */
async function scanCtx(ctx, levels) {
  const lvl = normalizeLevels(levels);
  const { excelDir, metaRoot, knfoDir } = ctxPaths(ctx);
  const baseDir = baseDirOf(ctx);

  // SIEMPRE usar SFTP directamente en lugar de JSON del File Monitor
  // Los JSON pueden estar desactualizados
  const sftp = await newSftp();
  
  let excelList = [];
  let knfoList = [];
  let metaList = [];
  
  try {
    console.log(`[${ts()}][${ctx}][SCAN] 📂 Leyendo archivos desde SFTP directamente...`);
    // Leer directamente desde SFTP
    excelList = await safeList(sftp, excelDir);
    knfoList = await safeList(sftp, knfoDir);
    
    // Para META, necesitamos listar recursivamente desde metaRoot
    if (lvl.includes('meta') || lvl.includes('upsert')) {
      try {
        console.log(`[${ts()}][${ctx}][SCAN] 🔍 Listando META recursivamente desde: ${metaRoot}`);
        const metaFiles = await sftp.list(metaRoot, true); // true = recursivo
        console.log(`[${ts()}][${ctx}][SCAN] 📋 Total archivos encontrados en metaRoot: ${(metaFiles || []).length}`);
        
        // Verificar tanto f.name como f.path porque sftp.list recursivo puede usar cualquiera
        metaList = (metaFiles || []).filter(f => {
          if (f.type !== '-') return false;
          const name = f.name || '';
          const path = f.path || '';
          const isMetaFile = isMeta(name) || isMeta(path);
          if (isMetaFile) {
            console.log(`[${ts()}][${ctx}][SCAN] ✅ META encontrado: name="${name}", path="${path}"`);
          }
          return isMetaFile;
        });
        console.log(`[${ts()}][${ctx}][SCAN] 📊 Archivos META filtrados: ${metaList.length}`);
      } catch (e) {
        console.warn(`[${ts()}][${ctx}][SCAN] ⚠️ Error listando META desde ${metaRoot}: ${e.message}`);
        console.warn(`[${ts()}][${ctx}][SCAN] ⚠️ Stack: ${e.stack}`);
        metaList = [];
      }
    }
    
    console.log(`[${ts()}][${ctx}][SCAN] 📊 SFTP: ${excelList.length} Excel, ${knfoList.length} KNFO, ${metaList.length} META`);
    if (excelList.length === 0) {
      console.warn(`[${ts()}][${ctx}][SCAN] ⚠️ No se encontraron archivos Excel en ${excelDir}`);
    }
    if (knfoList.length === 0) {
      console.warn(`[${ts()}][${ctx}][SCAN] ⚠️ No se encontraron archivos KNFO en ${knfoDir}`);
    }
    if (metaList.length === 0 && (lvl.includes('meta') || lvl.includes('upsert'))) {
      console.warn(`[${ts()}][${ctx}][SCAN] ⚠️ No se encontraron archivos META en ${metaRoot}`);
    }
  } catch (e) {
    console.error(`[${ts()}][${ctx}] Error leyendo desde SFTP: ${e.message}`);
    // Fallback a JSON si SFTP falla completamente
    try {
      const [filesXlsxJson, filesKnfoJson, filesMetaJson] = await Promise.all([
        readFileMonitorJson(FILES_XLSX_JSON),
        readFileMonitorJson(FILES_KNFO_JSON),
        readFileMonitorJson(FILES_META_JSON),
      ]);
      const xlsxFiltered = filterByContext(filesXlsxJson, ctx, baseDir);
      const knfoFiltered = filterByContext(filesKnfoJson, ctx, baseDir);
      const metaFiltered = filterByContext(filesMetaJson, ctx, baseDir);
      excelList = fileMonitorJsonToList(xlsxFiltered, '.xlsx');
      knfoList = fileMonitorJsonToList(knfoFiltered, '.knfo');
      metaList = fileMonitorJsonToList(metaFiltered, '.meta');
      console.log(`[${ts()}][${ctx}][SCAN] ⚠️ Usando fallback JSON: ${excelList.length} Excel, ${knfoList.length} KNFO, ${metaList.length} META`);
    } catch (fallbackError) {
      console.error(`[${ts()}][${ctx}] Error en fallback JSON: ${fallbackError.message}`);
      excelList = [];
      knfoList = [];
      metaList = [];
    }
  }

  try {
    const excel = [];
    for (const e of (excelList || [])) {
      if (e?.type !== '-' || !isXlsx(e.name)) continue;
      const base = fileBase(e.name);
      excel.push({
        name      : e.name,
        base      : base,                  // conservar caso ORIGINAL
        baseLower : base.toLowerCase(),    // normalizado para sets
        sizeBytes : Number(e.size) || 0,
        prefix    : matchTcode(e.name),
      });
    }

    const knfoOk = new Set(
      (knfoList || [])
        .filter(e => e?.type === '-' && isKnfo(e.name))
        .map(e => fileBase(e.name).toLowerCase())
    );

    // 2) META (si aplica): recolectar, deduplicar y limpiar
    const metaOk = new Map();           // baseLower -> { table, rel, abs, base, baseLower }
    const touchedTables = new Set();

    if (lvl.includes('meta') || lvl.includes('upsert')) {
      const metasByBase = new Map();    // baseLower -> [{ table, rel, abs, base, baseLower }]
      
      // Procesar archivos META directamente desde SFTP
      for (const metaFile of (metaList || [])) {
        if (!metaFile || metaFile.type !== '-') continue;
        
        // Extraer tabla desde la ruta del archivo
        // Cuando sftp.list se usa con recursivo, puede devolver rutas completas o relativas
        const filePath = metaFile.path || metaFile.name || '';
        const fileName = metaFile.name || path.basename(filePath);
        
        // Verificar que es un archivo META usando tanto name como path
        if (!isMeta(fileName) && !isMeta(filePath)) continue;
        
        let table = null;
        
        console.log(`[${ts()}][${ctx}][SCAN] 🔍 Procesando META: filePath="${filePath}", fileName="${fileName}"`);
        
        // Buscar el patrón /meta/meta/TABLA/ en la ruta completa
        const metaMatch = filePath.match(/\/meta\/meta\/([^\/]+)/);
        if (metaMatch) {
          table = metaMatch[1];
          console.log(`[${ts()}][${ctx}][SCAN] ✅ Tabla extraída (patrón 1): ${table}`);
        }
        
        // Si no se encontró, intentar desde name directamente (puede tener estructura tabla/archivo.meta)
        if (!table && fileName) {
          const parts = fileName.split('/');
          // Si tiene al menos 2 partes y la última es .meta, la primera parte es la tabla
          if (parts.length >= 2 && isMeta(parts[parts.length - 1])) {
            table = parts[parts.length - 2];
            console.log(`[${ts()}][${ctx}][SCAN] ✅ Tabla extraída (patrón 2): ${table}`);
          }
        }
        
        if (!table) {
          // Último intento: buscar en cualquier parte de la ruta
          const allParts = filePath.split('/');
          const metaIdx = allParts.findIndex(p => p === 'meta');
          if (metaIdx >= 0 && metaIdx + 1 < allParts.length) {
            table = allParts[metaIdx + 1];
            console.log(`[${ts()}][${ctx}][SCAN] ✅ Tabla extraída (patrón 3): ${table}`);
          }
        }
        
        if (!table) {
          console.warn(`[${ts()}][${ctx}][SCAN] ⚠️ No se pudo extraer tabla de: filePath="${filePath}", fileName="${fileName}"`);
          continue; // Si no hay tabla, saltar este archivo
        }
        
        const nombre = path.basename(filePath || fileName);
        const base = fileBase(nombre);            // ORIGINAL
        const baseLower = base.toLowerCase();
        const rel = path.join(table, nombre);
        // Construir ruta absoluta correcta
        const abs = path.isAbsolute(filePath) ? filePath : path.join(metaRoot, 'meta', table, nombre);
        
        (metasByBase.get(baseLower) || metasByBase.set(baseLower, []).get(baseLower))
          .push({ table, rel, abs, base, baseLower });
      }

      // Deduplicación entre tablas: si aparece en >1, eliminar TODAS
      const toDelete = [];
      metasByBase.forEach((arr, bLower) => {
        if (arr.length === 1) {
          metaOk.set(bLower, arr[0]); // conserva base con caso ORIGINAL
        } else if (arr.length > 1) {
          arr.forEach(x => toDelete.push(x));
        }
      });

      if (toDelete.length) {
        console.warn(`[${ts()}][${ctx}] meta duplicados: se eliminarán ${toDelete.length} archivo(s)`);
        if (sftp) {
        await Promise.all(toDelete.map(async x => {
          try {
            await withTimeout(sftp.delete(x.abs), SFTP_TIMEOUT_MS, `sftp.delete(${x.abs})`);
            touchedTables.add(x.table);
          } catch (e) {
            console.warn(`[${ts()}][${ctx}] no se pudo borrar duplicado ${x.abs}: ${e.message}`);
          }
        }));
        } else {
          console.warn(`[${ts()}][${ctx}] SFTP no disponible, no se pueden eliminar duplicados`);
        }
      }

      // Eliminar subdirectorios meta vacíos (solo si tenemos SFTP)
      if (sftp) {
      const tablesToCheck = new Set([...touchedTables, ...metaOk.values()].map(v => v.table));
      await Promise.all([...tablesToCheck].map(async (table) => {
        if (!table) return;
        const absTable = path.join(metaRoot, table);
          try {
        const list = await safeList(sftp, absTable);
        const metas = (list || []).filter(e => e?.type === '-' && isMeta(e.name));
        if (metas.length === 0) {
          try { await withTimeout(sftp.rmdir(absTable, true), SFTP_TIMEOUT_MS, `sftp.rmdir(${absTable})`); }
          catch { /* ignore */ }
            }
          } catch (e) {
            // Ignorar errores al verificar directorios
        }
      }));
      }
    }

    // 3) UPsert (si aplica) — verificación en BD
    const upsertOk = new Set(); // baseLower presentes en BD
    if (lvl.includes('upsert')) {
      const tablesIndex = new Map(); // tabla -> [base ORIGINAL]
      metaOk.forEach(({ table, base }) => {
        if (!table || !base) return;
        (tablesIndex.get(table) || tablesIndex.set(table, []).get(table)).push(base);
      });

      const tables = [...tablesIndex.keys()];
      for (let i = 0; i < tables.length; i += DB_PARALLEL) {
        const group = tables.slice(i, i + DB_PARALLEL);
        await Promise.all(group.map(async (table) => {
          const bases = tablesIndex.get(table) || [];
          await checkTableUpserts(table, bases, upsertOk);
        }));
      }
    }

    // 4) Proyección final por archivo excel
    const items = excel.map(x => {
      const bLower = x.baseLower;
      const m = metaOk.get(bLower);
      return {
        ctx,
        file      : x.name,
        base      : x.base,              // ORIGINAL
        baseLower : bLower,
        sizeBytes : x.sizeBytes,
        sizeMB    : x.sizeBytes / (1024 * 1024),
        prefix    : x.prefix,
        hasKnfo   : knfoOk.has(bLower),
        hasMeta   : Boolean(m),
        table     : m?.table || null,
        relMeta   : m?.rel || null,
        upsertOk  : upsertOk.has(bLower),
      };
    });

    // 5) Pendientes agrupados por tabla (solo meta ok y upsert faltante)
    const pendingByTable = new Map();
    for (const it of items) {
      if (it.hasMeta && !it.upsertOk && it.table && it.relMeta) {
        (pendingByTable.get(it.table) || pendingByTable.set(it.table, []).get(it.table)).push(it.relMeta);
      }
    }

    return {
      ctx,
      items,
      pendingByTable,
      counts: {
        totalExcel: items.length,
        knfoOk   : items.filter(i => i.hasKnfo).length,
        metaOk   : items.filter(i => i.hasMeta).length,
        upsertOk : items.filter(i => i.upsertOk).length,
      },
    };
  } finally {
    if (sftp) {
    try { await sftp.end(); } catch {}
    }
  }
}

/* ───────── API principal ─────────
   scanProcessingState({ ctxs, levels, printMode })
   printMode:
     - 'smart' (default): imprime tablas sólo si hubo cambios; si no hay cambios, imprime un aviso cada NOCHANGE_NOTIFY_MS
     - 'always': imprime tablas siempre
     - 'silent': nunca imprime
*/
async function scanProcessingState(opts = {}) {
  const {
    ctxs = CTX_LIST,
    levels = ['knfo','meta','upsert'],
    printMode = 'smart',
  } = opts;

  const lvl = normalizeLevels(levels);
  const results = await Promise.all(ctxs.map(ctx => scanCtx(ctx, lvl)));
  const allItems = results.flatMap(r => r.items);

  const newHash = computeStateHash(allItems);
  const changed = (newHash !== gLastHash);
  const now = Date.now();

  // Impresión según modo
  if (printMode === 'always') {
    printTables(results, allItems);
  } else if (printMode === 'smart') {
    if (changed) {
      printTables(results, allItems);
      gLastChangeAt = now;
      gLastNoChangeNotifiedAt = 0; // reset
    } else {
      if (now - gLastNoChangeNotifiedAt >= NOCHANGE_NOTIFY_MS) {
        console.log(`[${ts()}] No se han detectado cambios.`);
        gLastNoChangeNotifiedAt = now;
      }
    }
  } // 'silent' → no imprime

  if (changed) gLastHash = newHash;

  // Estructura de retorno
  const byCtx = new Map(results.map(r => [r.ctx, r]));
  const pending = new Map(results.map(r => [r.ctx, r.pendingByTable]));

  return {
    generatedAt: ts(),
    changed,
    hash: newHash,
    ctxs: byCtx,            // Map<ctx, { items, pendingByTable, counts }>
    items: allItems,        // array global
    pending,                // Map<ctx, Map<table, string[] relMeta>>
  };
}

/* ───────── Tablas en consola ───────── */
function pct(a, b) { return !b ? '0%' : `${((a * 100) / b).toFixed(1)}%`; }
function safeConsoleTable(rows) {
  if (typeof console.table === 'function') console.table(rows);
  else rows.forEach(r => console.log(r));
}

function printTables(results, allItems) {
  // Tabla 1: resumen por prefijo (tcode) global
  const prefAgg = new Map(); // prefix -> { total, knfoOk, metaOk, upsertOk }
  for (const it of allItems) {
    const p = it.prefix || 'OTHER';
    const agg = prefAgg.get(p) || { total: 0, knfoOk: 0, metaOk: 0, upsertOk: 0 };
    agg.total += 1;
    if (it.hasKnfo)  agg.knfoOk  += 1;
    if (it.hasMeta)  agg.metaOk  += 1;
    if (it.upsertOk) agg.upsertOk += 1;
    prefAgg.set(p, agg);
  }
  const prefixTable = [...prefAgg.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([prefix, v]) => ({
      prefix,
      total     : v.total,
      knfo_ok   : `${v.knfoOk}/${v.total} (${pct(v.knfoOk, v.total)})`,
      meta_ok   : `${v.metaOk}/${v.total} (${pct(v.metaOk, v.total)})`,
      upsert_ok : `${v.upsertOk}/${v.total} (${pct(v.upsertOk, v.total)})`,
    }));

  console.log(`\n[${ts()}] ===== Resumen por prefijo (tcode) =====`);
  safeConsoleTable(prefixTable);

  // Tabla 2: por tabla con pendientes (por ctx)
  const tableRows = [];
  for (const r of results) {
    r.pendingByTable.forEach((arr, table) => {
      const totInTable = r.items.filter(i => i.table === table && i.hasMeta).length;
      const pend = arr.length;
      if (pend > 0) {
        tableRows.push({
          ctx: r.ctx,
          table,
          pending: pend,
          total_meta_ok: totInTable,
          progress: `${totInTable - pend}/${totInTable} (${pct(totInTable - pend, totInTable)})`,
        });
      }
    });
  }
  tableRows.sort((a, b) => (a.ctx === b.ctx ? a.table.localeCompare(b.table) : a.ctx.localeCompare(b.ctx)));

  console.log(`\n[${ts()}] ===== Tablas con upsert PENDIENTE =====`);
  if (tableRows.length) safeConsoleTable(tableRows);
  else console.log('(Sin pendientes de upsert)');
}

/* ───────── Utilidad para orquestadores ───────── */
async function buildPendingQueues({ ctxs = CTX_LIST, levels = ['knfo','meta','upsert'], printMode = 'silent' } = {}) {
  const res = await scanProcessingState({ ctxs, levels, printMode });
  return res.pending;
}

/* ───────── Watcher opcional (CLI) ───────── */
function startWatch({ ctxs = CTX_LIST, levels = ['knfo','meta','upsert'] } = {}) {
  console.log(`[${ts()}] Watcher activo (SCAN_INTERVAL_MS=${SCAN_INTERVAL_MS}, NOCHANGE_NOTIFY_MS=${NOCHANGE_NOTIFY_MS})`);
  let ticking = false;

  const run = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await scanProcessingState({ ctxs, levels, printMode: 'smart' });
    } catch (e) {
      console.error(`[${ts()}] ERROR scan: ${e?.message || e}`);
    } finally {
      ticking = false;
    }
  };

  run(); // primera ejecución inmediata
  const timer = setInterval(run, SCAN_INTERVAL_MS);
  return () => clearInterval(timer);
}

/* ───────── Exports ───────── */
module.exports = {
  scanProcessingState,
  buildPendingQueues,
  startWatch,
  __const: {
    SFTP_TIMEOUT_MS,
    DB_PARALLEL,
    DB_CHUNK,
    CTX_LIST,
    PATTERNS,
    SCAN_INTERVAL_MS,
    NOCHANGE_NOTIFY_MS,
  },
  __state: {
    get lastHash() { return gLastHash; },
    get lastChangeAt() { return gLastChangeAt; },
    get lastNoChangeNotifiedAt() { return gLastNoChangeNotifiedAt; },
  }
};

/* ───────── CLI ───────── */
if (require.main === module) {
  startWatch();
}