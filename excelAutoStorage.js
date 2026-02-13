/* excelAutoStorage.js */
/* eslint-disable no-console */
'use strict';

const path = require('path').posix;
const http = require('http');
const repoInsertLite = require('./repoInsertLite');
const { CAN_BASE_DIR, CAS_BASE_DIR } = require('./sftpConfig');
const { scanProcessingState } = require('./scanProcessingState'); // <<< NUEVO
const crypto = require('crypto');
const { getRawConnection } = require('./dbMariaService');
const logger = require('./logger');

/* ═════════════ CONFIG ═════════════ */
const INTERVAL_MS    = Number(process.env.EXCEL_AUTO_INTERVAL_MS || 5_000);
const PARALLEL_LIMIT = Number(process.env.EXCEL_AUTO_PARALLEL   || 5);
const MIN_MB         = Number(process.env.EXCEL_AUTO_MIN_MB     || 0);
// MODO PRUEBA: Solo procesar CAN. Para volver a procesar ambos, cambiar a: ['CAN', 'CAS']
const CTXS           = ['CAN'];
// const CTXS           = ['CAN', 'CAS']; // ← Descomentar para producción
// Modo: 'continuous' = ejecución continua con intervalos, 'oneshot' = procesar y terminar
const EXECUTION_MODE = process.env.EXCEL_AUTO_MODE || 'continuous';
const PATTERNS       = [
  'MB51', 'MB5B','ME5A', 'ME2L',
  'ZMMR_SQVI_BUS_RAPIDA', 'MRO_IO','ZMMREPO', 'S_P99_41000062',
  'KOB1','KSB1','CJI3','ZFIR_STATSLOAD','CN41N','ZRPT_PS_PROJECT','IW49N',
  'LEK2DAT_STRUCTURE_EE','LEK2DAT_STRUCTURE_CC','LEK2DAT_STRUCTURE_CCEE','LEK2DAT_STRUCTURE_ACC',
  'LEK2DAT_FORECAST',
  'PRESU','PATRI'
];

/* ═════════════ STATE ═════════════
   - No se hacen escaneos aquí. Solo se consumen resultados del escaneo masivo.
   - queues: ctx -> Map<table, Task[]>
   - Task: { base, file, sizeBytes }
*/
const queues       = new Map();
const locked       = new Set();     // "ctx:table"
const inserted     = new Set();     // base (por sesión)
const prefixTotals = new Map();     // "ctx/prefix" -> { done, total }
const workingTables = new Map(); // key = `${ctx}/${tbl}` → nombre tabla de trabajo

let scanGen   = 0;
let scanning  = false;

/* ═════════════ UTILS ═════════════ */
const pf  = tbl => String(tbl || '').split('$')[0];
const baseDirOf = ctx => (ctx === 'CAN' ? CAN_BASE_DIR : CAS_BASE_DIR);
const excelPathOf = (ctx, file) => path.join(baseDirOf(ctx), 'sap-files', 'excel', file);
const MB = (bytes) => (Number(bytes || 0) / (1024 * 1024));

function queuesEmpty() {
  return ![...queues.values()].some(m => [...m.values()].some(arr => arr.length));
}

function addTotal(ctx, tbl, delta) {
  const key = `${ctx}/${pf(tbl)}`;
  const obj = prefixTotals.get(key) || { done: 0, total: 0 };
  obj.total += delta;
  prefixTotals.set(key, obj);
}
function incDone(ctx, tbl) {
  const key = `${ctx}/${pf(tbl)}`;
  const obj = prefixTotals.get(key) || { done: 0, total: 0 };
  obj.done += 1;
  prefixTotals.set(key, obj);
  logger.info('PROGRESS', `${key}: ${obj.done}/${obj.total} procesados`, null, {
    ctx,
    table: tbl,
    done: obj.done,
    total: obj.total,
    percentage: ((obj.done / obj.total) * 100).toFixed(1) + '%'
  });
}

function tableMatchesPatterns(tbl) {
  const up = String(tbl || '').toUpperCase();
  return PATTERNS.some(p => up.startsWith(p));
}

async function refreshQueuesFromScan(tag) {
  if (scanning) return;
  scanning = true;
  try {
    const res = await scanProcessingState({
      ctxs: CTXS,
      levels: ['knfo','meta','upsert'], // parámetro correcto
      printMode: 'silent',              // el escáner ya imprime por su cuenta cuando corresponde
    });

    const local = new Map(); // ctx -> Map<table, Task[]>

    // Reiniciar contadores por pasada
    prefixTotals.clear();
    
    // Estadísticas de filtrado
    const stats = {
      totalItems: 0,
      noMeta: 0,
      alreadyUpserted: 0,
      noTable: 0,
      alreadyInserted: 0,
      patternMismatch: 0,
      sizeTooSmall: 0,
      accepted: 0
    };
    
    for (const ctx of CTXS) {
      // res.ctxs es un Map<string, { items, pendingByTable, counts }>
      const bucket = res.ctxs instanceof Map ? res.ctxs.get(ctx) : res.ctxs?.[ctx];
      const items = bucket?.items || [];
      stats.totalItems += items.length;

      const byTable = new Map();
      for (const it of items) {
        const { base, file, sizeBytes, hasMeta, upsertOk, table } = it;

        // Solo encolamos upsert pendientes (meta ok y aún no presente en BD)
        if (!hasMeta) {
          stats.noMeta++;
          continue;
        }
        if (upsertOk) {
          stats.alreadyUpserted++;
          continue;
        }
        if (!table) {
          stats.noTable++;
          continue;
        }

        // Evitar reintentos en la misma sesión si ya lo procesamos una vez
        if (inserted.has(base)) {
          stats.alreadyInserted++;
          continue;
        }

        // Filtro por patrón en nombre de tabla (comportamiento original)
        if (!tableMatchesPatterns(table)) {
          stats.patternMismatch++;
          continue;
        }

        // Umbral de tamaño (MIN_MB). Si sizeBytes es 0/undefined, se descarta.
        const mb = MB(sizeBytes);
        if (MIN_MB > 0 && !(mb >= MIN_MB)) {
          stats.sizeTooSmall++;
          continue;
        }

        stats.accepted++;
        (byTable.get(table) || byTable.set(table, []).get(table))
          .push({ base, file, sizeBytes });
      }

      // Llevar totales por prefijo (con la heurística del prefijo del nombre de tabla)
      for (const [tbl, arr] of byTable) addTotal(ctx, tbl, arr.length);

      local.set(ctx, byTable);
    }

    // Reemplazar colas globales solo cuando no hay nada procesándose
    if (locked.size === 0) {
      queues.clear();
      for (const ctx of CTXS) queues.set(ctx, local.get(ctx) || new Map());
    }

    const totalPend = [...queues.values()]
      .reduce((acc, m) => acc + [...m.values()].reduce((a, arr) => a + arr.length, 0), 0);

    const byCtx = {};
    for (const ctx of CTXS) {
      const map = queues.get(ctx);
      if (map) {
        const ctxTotal = [...map.values()].reduce((a, arr) => a + arr.length, 0);
        if (ctxTotal > 0) {
          byCtx[ctx] = ctxTotal;
        }
      }
    }

    logger.info('SCAN', `Escaneo masivo completado (generación ${scanGen})`, null, {
      generation: scanGen,
      totalPending: totalPend,
      byContext: byCtx,
      scanType: tag,
      stats: {
        totalItems: stats.totalItems,
        noMeta: stats.noMeta,
        alreadyUpserted: stats.alreadyUpserted,
        noTable: stats.noTable,
        alreadyInserted: stats.alreadyInserted,
        patternMismatch: stats.patternMismatch,
        sizeTooSmall: stats.sizeTooSmall,
        accepted: stats.accepted
      }
    });
  } catch (e) {
    logger.error('SCAN', `Fallo al consumir escaneo masivo: ${e.message}`, null, {
      scanType: tag,
      error: e.message,
      stack: e.stack
    });
  } finally {
    scanning = false;
  }
}

/* ═════════════ PICK & PROCESS ═════════════
   - Procesa hasta PARALLEL_LIMIT tareas en paralelo.
   - Bloquea por ctx:table para evitar doble upsert simultáneo en la misma tabla.
   - Sin noción de "LARGE" (solo se respeta MIN_MB ya aplicado al encolar).
*/
function pickBatch(max) {
  const picks = [];

  for (const ctx of CTXS) {
    const map = queues.get(ctx);
    if (!map) continue;

    for (const [tbl, arr] of map) {
      if (!arr.length) continue;

      const lockKey = `${ctx}:${tbl}`;
      if (locked.has(lockKey)) continue;

      const task = arr.shift(); // FIFO
      picks.push({ ctx, tbl, task });
      locked.add(lockKey);

      if (picks.length === max) return picks;
    }
  }
  return picks;
}

async function processOne({ ctx, tbl, task }) {
  const { base, file } = task;
  const lockKey = `${ctx}:${tbl}`;
  const wkKey   = `${ctx}/${tbl}`;
  const fileName = file || `${base}.xlsx`;
  const taskId = logger.createTaskId(ctx, tbl, fileName);
  
  try {
    logger.logTaskStart(taskId, ctx, tbl, fileName);
    const targetOverride = workingTables.get(wkKey) || null;

    const res = await repoInsertLite({
      file: fileName,
      source: ctx,
      targetOverride,
      skipRename: true
    });

    if (!workingTables.has(wkKey) && res?.table) {
      workingTables.set(wkKey, res.table);
      logger.info('TABLE_CREATED', `Tabla de trabajo creada: ${res.table}`, taskId, {
        workingTable: res.table,
        finalTable: res.finalTable || 'pending'
      });
    }

    inserted.add(base);
    incDone(ctx, tbl);
    
    logger.logTaskEnd(taskId, true, {
      rowsInserted: res?.rowsInserted || 0,
      rowsUpdated: res?.rowsUpdated || 0,
      table: res?.table || tbl,
      finalTable: res?.finalTable || null
    });
  } catch (e) {
    const errorMsg = e?.message || String(e);
    const isFileNotFound = errorMsg.includes('No such file') || 
                           errorMsg.includes('ENOENT') ||
                           errorMsg.includes('does not exist');
    
    if (isFileNotFound) {
      // Archivo no existe en SFTP: marcarlo como procesado para evitar reintentos infinitos
      logger.warn('FILE_NOT_FOUND', `Archivo no existe en SFTP, marcando como procesado: ${fileName}`, taskId, {
        ctx,
        table: tbl,
        file: fileName,
        error: errorMsg
      });
      inserted.add(base); // Marcar como procesado para evitar reintentos
      incDone(ctx, tbl); // Contar como procesado (aunque falló)
    } else {
      logger.logTaskEnd(taskId, false, null, e);
    }
  } finally {
    const map = queues.get(ctx);
    const arr = map?.get(tbl);
    const nowEmpty = !arr || arr.length === 0;

    if (nowEmpty) {
      try {
        await finalizePrefixOnce(ctx, tbl);
      } catch (e) {
        logger.error('FINALIZE', `Error finalizando prefijo ${ctx}/${tbl}`, null, {
          ctx,
          table: tbl,
          error: e.message,
          stack: e.stack
        });
      }
      if (map) map.delete(tbl);
    }

    locked.delete(lockKey);
  }
}
async function finalizePrefixOnce(ctx, tblPrefix) {
  const wkKey = `${ctx}/${tblPrefix}`;
  const curr  = workingTables.get(wkKey);
  if (!curr) return;

  let db;
  try {
    db = await getRawConnection();
    await db.query("SET time_zone = '+00:00'");

    const [rowsH] = await db.query(
      `SELECT DISTINCT LOWER(cat_hash_code) AS h
         FROM \`${curr}\`
        WHERE cat_hash_code IS NOT NULL AND cat_hash_code <> ''
        ORDER BY 1`
    );
    const h = crypto.createHash('sha1');
    for (const r of rowsH || []) h.update(String(r.h || ''));
    const h8 = h.digest('hex').slice(0, 8).toLowerCase();

    const finalName = `${tblPrefix}$${h8}`;
    if (finalName !== curr) {
      await db.query(`DROP TABLE IF EXISTS \`${finalName}\``);
      await db.query(`RENAME TABLE \`${curr}\` TO \`${finalName}\``);
      logger.info('RENAME', `Tabla renombrada: ${curr} → ${finalName}`, null, {
        ctx,
        prefix: tblPrefix,
        workingTable: curr,
        finalTable: finalName,
        hash: h8
      });
    } else {
      logger.info('RENAME', `Tabla sin cambios: ${finalName}`, null, {
        ctx,
        prefix: tblPrefix,
        table: finalName,
        hash: h8
      });
    }
  } finally {
    try { await db?.release(); } catch {}
    workingTables.delete(wkKey);
  }
}
/* ═════════════ SCHEDULER ═════════════
   Política pedida:
   - Hacer un escaneo masivo.
   - Procesar **todo** lo pendiente (en lotes PARALLEL_LIMIT).
   - Solo cuando se termina, ejecutar **otro** escaneo masivo.
*/
let ticking = false; // Flag para evitar múltiples ejecuciones simultáneas de tick()

async function tick() {
  // Evitar ejecuciones simultáneas
  if (ticking) {
    logger.debug('TICK', 'Tick ya en ejecución, omitiendo...', null, {
      queuesEmpty: queuesEmpty(),
      locked: locked.size,
      totalPending: [...queues.values()].reduce((sum, m) => 
        sum + [...m.values()].reduce((s, arr) => s + arr.length, 0), 0)
    });
    return;
  }

  ticking = true;
  try {
    // 1) Si no hay nada en curso ni en cola → NO hacer escaneo automático
    // Los escaneos solo se ejecutan cuando se activan manualmente o por WebSocket
    if (queuesEmpty() && locked.size === 0) {
      // No hacer nada, esperar a que se active manualmente
      return;
    }

    // 2) Capacidad disponible
    const avail = PARALLEL_LIMIT - locked.size;
    if (avail <= 0) {
      // Si no hay capacidad pero hay trabajo pendiente, reintentar pronto
      if (!queuesEmpty()) {
        setTimeout(() => tick().catch(e => logger.error('TICK', `Error en tick recursivo: ${e.message}`, null, {
          error: e.message,
          stack: e.stack
        })), 1000);
      }
      return;
    }

    // 3) Selección y procesamiento
    const batch = pickBatch(avail);
    if (!batch.length) {
      // Si no hay batch pero hay trabajo pendiente, reintentar pronto
      if (!queuesEmpty()) {
        setTimeout(() => tick().catch(e => logger.error('TICK', `Error en tick recursivo: ${e.message}`, null, {
          error: e.message,
          stack: e.stack
        })), 1000);
      }
      return;
    }

    logger.logParallelBatch('BATCH', batch, `Procesando lote de ${batch.length} tarea(s) en paralelo`);
    await Promise.all(batch.map(processOne));
    
    // Después de procesar, si aún hay trabajo, continuar
    if (!queuesEmpty() || locked.size > 0) {
      setTimeout(() => tick().catch(e => logger.error('TICK', `Error en tick recursivo: ${e.message}`, null, {
        error: e.message,
        stack: e.stack
      })), 100);
    }
  } finally {
    ticking = false;
  }
}

/* ═════════════ START ═════════════ */
function start() {
  if (global.__excelAutoStorage_started) return;
  global.__excelAutoStorage_started = true;

  // Inicializa colas vacías
  CTXS.forEach(c => queues.set(c, new Map()));

  (async () => {
    logger.info('START', `Scheduler ETL Upsert iniciado (modo WebSocket - sin scans automáticos)`, null, {
      mode: 'websocket',
      minMB: MIN_MB,
      parallelLimit: PARALLEL_LIMIT,
      contexts: CTXS.join(', '),
      patterns: PATTERNS.length
    });
    
    // NO hacer scan automático al inicio ni con setInterval
    // Solo se ejecutará cuando llegue señal por WebSocket/HTTP
    
    // Iniciar loop de procesamiento continuo
    // Ejecutar tick() periódicamente para procesar archivos pendientes
    const processLoop = async () => {
      try {
        await tick();
      } catch (e) {
        logger.error('PROCESS_LOOP', `Error en loop de procesamiento: ${e.message}`, null, {
          error: e.message,
          stack: e.stack
        });
      }
      // Continuar el loop cada 2 segundos si hay trabajo o cada 10 segundos si no hay
      const delay = (!queuesEmpty() || locked.size > 0) ? 2000 : 10000;
      setTimeout(processLoop, delay);
    };
    
    // Iniciar el loop después de un breve delay
    setTimeout(processLoop, 2000);
    
    // Crear servidor HTTP simple para recibir señales de scan
    const SCAN_PORT = Number(process.env.ETL_UPSERT_SCAN_PORT || 3001);
    const BIND_HOST = process.env.ETL_UPSERT_BIND_HOST || '0.0.0.0';
    const server = http.createServer(async (req, res) => {
      const clientIP = req.socket.remoteAddress || 'unknown';
      
      // Endpoint para obtener estado del procesamiento
      if (req.method === 'GET' && req.url === '/status') {
        // Calcular estadísticas
        const totalPending = [...queues.values()].reduce((sum, m) => 
          sum + [...m.values()].reduce((s, arr) => s + arr.length, 0), 0
        );
        
        const byContext = {};
        for (const ctx of CTXS) {
          const map = queues.get(ctx);
          byContext[ctx] = [...(map?.values() || [])].reduce((s, arr) => s + arr.length, 0);
        }
        
        // Calcular progreso total
        let totalDone = 0;
        let totalTotal = 0;
        for (const [key, obj] of prefixTotals.entries()) {
          totalDone += obj.done || 0;
          totalTotal += obj.total || 0;
        }
        
        // Calcular capacidad disponible (sin modificar las colas)
        const avail = PARALLEL_LIMIT - locked.size;
        let nextBatchSize = 0;
        if (avail > 0) {
          // Contar cuántos archivos se podrían procesar sin modificar las colas
          for (const ctx of CTXS) {
            const map = queues.get(ctx);
            if (!map) continue;
            for (const [tbl, arr] of map) {
              if (!arr.length) continue;
              const lockKey = `${ctx}:${tbl}`;
              if (locked.has(lockKey)) continue;
              nextBatchSize++;
              if (nextBatchSize >= avail) break;
            }
            if (nextBatchSize >= avail) break;
          }
        }
        
        const status = {
          success: true,
          scanning,
          ticking,
          scanGen,
          queuesEmpty: queuesEmpty(),
          totalPending,
          byContext,
          locked: Array.from(locked),
          lockedCount: locked.size,
          workingTables: Array.from(workingTables.entries()).map(([k, v]) => ({ key: k, table: v })),
          capacity: {
            parallelLimit: PARALLEL_LIMIT,
            available: avail,
            nextBatchSize: Math.min(nextBatchSize, avail)
          },
          progress: {
            done: totalDone,
            total: totalTotal,
            percentage: totalTotal > 0 ? ((totalDone / totalTotal) * 100).toFixed(1) : 0
          },
          prefixTotals: Object.fromEntries(prefixTotals.entries())
        };
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status));
        return;
      }
      
      // Endpoint para obtener el estado de seguimiento de un archivo específico
      if (req.method === 'GET' && req.url.startsWith('/track/')) {
        const filename = decodeURIComponent(req.url.replace('/track/', ''));
        const fileBase = filename.replace(/\.xlsx$/i, '');
        
        // Verificar si el archivo está en las colas o fue procesado
        let isInQueue = false;
        let isProcessing = false;
        let tableName = null;
        let hasTable = false;
        let rowCount = 0;
        
        for (const ctx of CTXS) {
          const map = queues.get(ctx);
          if (!map) continue;
          for (const [tbl, arr] of map) {
            if (arr.some(item => item.base === fileBase || item.base === fileBase.toLowerCase())) {
              isInQueue = true;
              tableName = tbl;
              break;
            }
          }
          if (isInQueue) break;
        }
        
        // Verificar si está siendo procesado
        for (const [key, info] of workingTables.entries()) {
          if (info.file === filename || info.file === fileBase) {
            isProcessing = true;
            tableName = info.table;
            break;
          }
        }
        
        // Verificar si fue procesado (está en inserted)
        const wasProcessed = inserted.has(fileBase) || inserted.has(fileBase.toLowerCase());
        
        // Verificar si existe la tabla en la base de datos y contar filas
        if (tableName) {
          try {
            const db = await getDb();
            const [rows] = await db.query(`SELECT COUNT(*) as count FROM \`${tableName}\` WHERE cat_filebase = ? OR cat_filebase = ?`, [fileBase, fileBase.toLowerCase()]);
            rowCount = rows[0]?.count || 0;
            hasTable = rowCount > 0;
          } catch (e) {
            // Tabla puede no existir aún
            hasTable = false;
          }
        }
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          filename,
          fileBase,
          status: {
            inQueue: isInQueue,
            processing: isProcessing,
            processed: wasProcessed,
            tableName,
            hasTable,
            rowCount
          },
          pipeline: {
            step3_upsert: wasProcessed || hasTable ? 'completed' : (isProcessing ? 'processing' : (isInQueue ? 'pending' : 'waiting'))
          }
        }));
        return;
      }
      
      // Endpoint para ejecución manual
      if ((req.method === 'POST' || req.method === 'GET') && req.url === '/run') {
        logger.info('SCAN_TRIGGER', `Solicitud de ejecución manual recibida desde ${clientIP}`, null, {
          source: 'manual'
        });
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ 
          success: true, 
          message: 'Procesamiento iniciado manualmente' 
        }));
        
        // Ejecutar escaneo y luego procesar en bucle hasta completar
        (async () => {
          try {
            await refreshQueuesFromScan(scanGen === 0 ? 'BOOT' : 'RESCAN');
            scanGen += 1;
            
            // Procesar en bucle hasta que no haya más archivos pendientes
            let iterations = 0;
            const MAX_ITERATIONS = 10000; // Límite de seguridad
            
            while (iterations < MAX_ITERATIONS) {
              iterations++;
              
              // Si no hay nada pendiente, terminar
              if (queuesEmpty() && locked.size === 0) {
                logger.info('PROCESS_COMPLETE', `Procesamiento manual completado después de ${iterations} iteraciones`, null, {
                  iterations,
                  processed: inserted.size
                });
                break;
              }
              
              // Ejecutar tick para procesar un lote
              await tick();
              
              // Pequeña pausa para evitar saturar
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            
            if (iterations >= MAX_ITERATIONS) {
              logger.warn('PROCESS_LIMIT', `Procesamiento manual alcanzó el límite de iteraciones`, null, {
                iterations: MAX_ITERATIONS,
                remaining: [...queues.values()].reduce((sum, m) => 
                  sum + [...m.values()].reduce((s, arr) => s + arr.length, 0), 0)
              });
            }
          } catch (e) {
            logger.error('TICK', `Error en ciclo de procesamiento: ${e.message}`, null, {
              error: e.message,
              stack: e.stack
            });
          }
        })();
        return;
      }
      
      // Endpoint para señal de WebSocket (scan)
      if (req.method === 'POST' && req.url === '/scan') {
        logger.info('SCAN_TRIGGER', `Señal de scan recibida por HTTP desde ${clientIP}`, null, {
          source: 'websocket'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'Scan iniciado' }));
        
        // Ejecutar escaneo y luego procesar en bucle hasta completar
        (async () => {
          try {
            await refreshQueuesFromScan(scanGen === 0 ? 'BOOT' : 'RESCAN');
            scanGen += 1;
            
            // Procesar en bucle hasta que no haya más archivos pendientes
            let iterations = 0;
            const MAX_ITERATIONS = 10000; // Límite de seguridad
            
            while (iterations < MAX_ITERATIONS) {
              iterations++;
              
              // Si no hay nada pendiente, terminar
              if (queuesEmpty() && locked.size === 0) {
                logger.info('PROCESS_COMPLETE', `Procesamiento completado después de ${iterations} iteraciones`, null, {
                  iterations,
                  processed: inserted.size
                });
                break;
              }
              
              // Ejecutar tick para procesar un lote
              await tick();
              
              // Pequeña pausa para evitar saturar
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            
            if (iterations >= MAX_ITERATIONS) {
              logger.warn('PROCESS_LIMIT', `Procesamiento alcanzó el límite de iteraciones`, null, {
                iterations: MAX_ITERATIONS,
                remaining: [...queues.values()].reduce((sum, m) => 
                  sum + [...m.values()].reduce((s, arr) => s + arr.length, 0), 0)
              });
            }
          } catch (e) {
            logger.error('TICK', `Error en ciclo de procesamiento: ${e.message}`, null, {
              error: e.message,
              stack: e.stack
            });
          }
        })();
        return;
      }
      
      // Endpoint no encontrado
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Not found' }));
    });
    
    server.listen(SCAN_PORT, BIND_HOST, () => {
      logger.info('HTTP_SERVER', `Servidor HTTP de scan escuchando en http://${BIND_HOST}:${SCAN_PORT}/scan`, null, {
        port: SCAN_PORT
      });
    });
    
    server.on('error', (err) => {
      logger.error('HTTP_SERVER', `Error en servidor HTTP: ${err.message}`, null, {
        error: err.message,
        stack: err.stack
      });
    });
  })();
}

module.exports = { start, tick };
if (require.main === module) start();