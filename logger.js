/* logger.js
   ───────────────────────────────────────────────────────────────
   Sistema de logging centralizado con soporte para procesos paralelos
   y formato mejorado con saltos de línea.
   ================================================================= */

const fs = require('fs');
const path = require('path');
const { EOL } = require('os');

// Asegurar que EOL sea siempre un salto de línea visible
const NEWLINE = EOL || '\n';

/* ═════════════ CONFIG ═════════════ */
const LOG_DIR = process.env.LOG_DIR || path.join(__dirname);
const LOG_FILE = path.join(LOG_DIR, 'etl_upsert.log');
const LOG_LEVEL = process.env.LOG_LEVEL || 'INFO';
const ENABLE_CONSOLE = process.env.ENABLE_CONSOLE !== 'false';
const ENABLE_FILE = process.env.ENABLE_FILE !== 'false';
const MAX_LOG_SIZE = 50 * 1024 * 1024; // 50MB

/* ═════════════ LEVELS ═════════════ */
const LEVELS = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3
};

const LEVEL_NAMES = ['DEBUG', 'INFO', 'WARN', 'ERROR'];
const CURRENT_LEVEL = LEVELS[LOG_LEVEL] || LEVELS.INFO;

/* ═════════════ STATE ═════════════ */
let taskCounter = 0;
const activeTasks = new Map(); // taskId -> { ctx, tbl, file, startTime }

/* ═════════════ UTILS ═════════════ */
function timestamp() {
  return new Date().toISOString();
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
}

function ensureLogFile() {
  if (!ENABLE_FILE) return;
  try {
    const dir = path.dirname(LOG_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch (e) {
    console.error(`[logger] Error creando directorio de logs: ${e.message}`);
  }
}

function rotateLogIfNeeded() {
  if (!ENABLE_FILE) return;
  try {
    if (fs.existsSync(LOG_FILE)) {
      const stats = fs.statSync(LOG_FILE);
      if (stats.size > MAX_LOG_SIZE) {
        const backup = `${LOG_FILE}.${Date.now()}`;
        fs.renameSync(LOG_FILE, backup);
        // Mantener solo los últimos 5 backups
        const files = fs.readdirSync(path.dirname(LOG_FILE))
          .filter(f => f.startsWith(path.basename(LOG_FILE)) && f !== path.basename(LOG_FILE))
          .sort()
          .reverse();
        files.slice(5).forEach(f => {
          try {
            fs.unlinkSync(path.join(path.dirname(LOG_FILE), f));
          } catch {}
        });
      }
    }
  } catch (e) {
    // Ignorar errores de rotación
  }
}

function writeLog(level, tag, message, taskId = null, extra = {}) {
  if (LEVELS[level] < CURRENT_LEVEL) return;

  const ts = timestamp();
  const levelStr = level.padEnd(5);
  const taskStr = taskId ? `[TASK:${taskId}]` : '';
  const tagStr = tag ? `[${tag}]` : '';
  
  // Información de tarea activa si existe
  let taskInfo = '';
  if (taskId && activeTasks.has(taskId)) {
    const task = activeTasks.get(taskId);
    taskInfo = ` [${task.ctx}/${task.tbl}/${task.file}]`;
  }

  // Formato principal con separador visual claro
  const separator = '─'.repeat(80);
  const mainLine = `${separator}${NEWLINE}${ts} | ${levelStr} | ${taskStr}${tagStr}${taskInfo}${NEWLINE}Mensaje: ${message}`;
  
  // Líneas adicionales si hay datos extra - cada una en su propia línea
  let extraLines = '';
  if (Object.keys(extra).length > 0) {
    const extraEntries = Object.entries(extra)
      .filter(([k, v]) => v != null && v !== '')
      .map(([k, v]) => {
        const value = typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
        // Si el valor es muy largo o es un objeto, formatearlo mejor
        if (typeof v === 'object' && v !== null) {
          const jsonStr = JSON.stringify(v, null, 2);
          return `  • ${k}:${NEWLINE}${jsonStr.split(NEWLINE).map(line => `    ${line}`).join(NEWLINE)}`;
        }
        // Limitar longitud de valores largos
        const strValue = String(value);
        if (strValue.length > 200) {
          return `  • ${k}: ${strValue.substring(0, 200)}... (truncado)`;
        }
        return `  • ${k}: ${strValue}`;
      });
    
    extraLines = `${NEWLINE}Detalles:${NEWLINE}${extraEntries.join(NEWLINE)}`;
  }

  // Construir mensaje completo con saltos de línea explícitos
  const fullMessage = `${mainLine}${extraLines}${NEWLINE}${separator}`;
  // Siempre terminar con doble salto de línea para separar logs
  const output = `${fullMessage}${NEWLINE}${NEWLINE}`;

  // Escribir a consola - usar console.log/error para mejor compatibilidad
  if (ENABLE_CONSOLE) {
    if (level === 'ERROR') {
      console.error(output);
    } else if (level === 'WARN') {
      console.warn(output);
    } else {
      console.log(output);
    }
  }

  // Escribir a archivo
  if (ENABLE_FILE) {
    try {
      rotateLogIfNeeded();
      fs.appendFileSync(LOG_FILE, output, 'utf8');
    } catch (e) {
      if (ENABLE_CONSOLE) {
        console.error(`[logger] Error escribiendo a archivo: ${e.message}${NEWLINE}`);
      }
    }
  }
}

/* ═════════════ API PÚBLICA ═════════════ */

function createTaskId(ctx, tbl, file) {
  const taskId = `T${++taskCounter}`;
  activeTasks.set(taskId, {
    ctx,
    tbl,
    file: file || 'unknown',
    startTime: Date.now()
  });
  return taskId;
}

function finishTask(taskId) {
  if (!taskId || !activeTasks.has(taskId)) return;
  
  const task = activeTasks.get(taskId);
  const duration = Date.now() - task.startTime;
  activeTasks.delete(taskId);
  
  return {
    ctx: task.ctx,
    tbl: task.tbl,
    file: task.file,
    duration
  };
}

function debug(tag, message, taskId = null, extra = {}) {
  writeLog('DEBUG', tag, message, taskId, extra);
}

function info(tag, message, taskId = null, extra = {}) {
  writeLog('INFO', tag, message, taskId, extra);
}

function warn(tag, message, taskId = null, extra = {}) {
  writeLog('WARN', tag, message, taskId, extra);
}

function error(tag, message, taskId = null, extra = {}) {
  writeLog('ERROR', tag, message, taskId, extra);
}

function logTaskStart(taskId, ctx, tbl, file) {
  info('TASK_START', `Iniciando procesamiento`, taskId, {
    ctx,
    table: tbl,
    file: file || 'unknown'
  });
}

function logTaskEnd(taskId, success = true, result = null, errorObj = null) {
  const taskInfo = finishTask(taskId);
  if (!taskInfo) return;

  const extra = {
    duration: formatDuration(taskInfo.duration),
    ctx: taskInfo.ctx,
    table: taskInfo.tbl,
    file: taskInfo.file
  };

  if (result) {
    if (typeof result === 'object') {
      Object.assign(extra, result);
    } else {
      extra.result = result;
    }
  }

  if (errorObj) {
    extra.error = errorObj.message || String(errorObj);
    if (errorObj.stack) {
      extra.stack = errorObj.stack.split(EOL).slice(0, 5).join(EOL);
    }
  }

  if (success) {
    info('TASK_END', `Procesamiento completado exitosamente`, taskId, extra);
  } else {
    error('TASK_END', `Procesamiento falló`, taskId, extra);
  }
}

function logParallelBatch(tag, batch, action) {
  info('PARALLEL', `${action} - Lote de ${batch.length} tarea(s)`, null, {
    batch: batch.map(b => ({
      ctx: b.ctx,
      table: b.tbl,
      file: b.task?.file || b.task?.base || 'unknown'
    }))
  });
}

function logSummary(tag, summary) {
  info('SUMMARY', summary.message || 'Resumen de ejecución', null, summary);
}

// Inicializar
ensureLogFile();

module.exports = {
  createTaskId,
  finishTask,
  logTaskStart,
  logTaskEnd,
  logParallelBatch,
  logSummary,
  debug,
  info,
  warn,
  error,
  LEVELS,
  LEVEL_NAMES
};
