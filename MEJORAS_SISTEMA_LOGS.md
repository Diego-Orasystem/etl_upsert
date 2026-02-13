# 📊 Mejoras del Sistema de Logs - ETL Upsert

## 🎯 Objetivo

Mejorar el sistema de logging para:
- ✅ Capturar logs de procesos paralelos (multihilo)
- ✅ Formato consistente con saltos de línea
- ✅ Identificadores de tarea para rastrear procesos individuales
- ✅ Logs detallados y estructurados
- ✅ Mejor captura desde el cliente WebSocket

---

## 🔧 Cambios Realizados

### 1. Nuevo Módulo de Logging Centralizado (`logger.js`)

Se creó un sistema de logging centralizado con las siguientes características:

#### Características Principales

- **Formato estructurado**: Cada log incluye timestamp, nivel, tag, y datos adicionales
- **Identificadores de tarea**: Cada proceso paralelo tiene un ID único (T1, T2, T3...)
- **Información contextual**: Incluye contexto de la tarea (ctx, tabla, archivo)
- **Saltos de línea**: Formato legible con saltos de línea apropiados
- **Rotación automática**: Los logs se rotan cuando superan 50MB
- **Niveles configurables**: DEBUG, INFO, WARN, ERROR

#### Ejemplo de Formato

```
2024-01-15T10:30:45.123Z INFO  [TASK:T1] [TASK_START] Iniciando procesamiento
  → ctx: CAN
  → table: MB51$abc123
  → file: MB51_20240115.xlsx
```

### 2. Actualización de `excelAutoStorage.js`

- ✅ Reemplazado `console.error` por el nuevo logger
- ✅ Agregados identificadores de tarea para procesos paralelos
- ✅ Logging de inicio y fin de cada tarea
- ✅ Logging de lotes paralelos con detalles
- ✅ Logging de escaneos masivos con estadísticas

#### Nuevos Logs Incluidos

- `START`: Inicio del scheduler con configuración
- `SCAN`: Escaneos masivos con estadísticas por contexto
- `BATCH`: Lotes de procesamiento paralelo
- `TASK_START`: Inicio de cada tarea individual
- `TASK_END`: Finalización con métricas (duración, filas insertadas, etc.)
- `PROGRESS`: Progreso de procesamiento por tabla
- `RENAME`: Renombrado de tablas de trabajo a finales
- `ERROR`: Errores con contexto completo

### 3. Actualización de `repoInsertLite.js`

- ✅ Reemplazados `console.error`, `console.warn`, `console.log`
- ✅ Logging de inicio y fin del procesamiento
- ✅ Logging detallado de errores de truncamiento
- ✅ Logging de lectura de Excel con progreso
- ✅ Logging de renombrado de tablas

#### Nuevos Logs Incluidos

- `REPO_START`: Inicio del procesamiento de un archivo
- `REPO_END`: Finalización con métricas completas
- `REPO_RENAME`: Renombrado de tablas
- `TRUNCATED`: Errores de truncamiento con contexto completo
- `READ`: Progreso de lectura de Excel
- `LOAD_META`: Carga de archivos .meta

### 4. Mejora del Cliente WebSocket (`cliente_websocket_upsert.py`)

- ✅ Captura de salida en tiempo real línea por línea
- ✅ Filtrado de líneas importantes (ERROR, WARN, TASK, etc.)
- ✅ Mostrado de resumen de ejecución
- ✅ Mejor manejo de errores con contexto

---

## 📁 Archivos de Log

### Log Principal

**Ubicación**: `/home/fits/codigo/Desktop/etl_upsert/etl_upsert.log`

Este archivo contiene todos los logs del proceso ETL Upsert con formato estructurado.

### Rotación Automática

- Cuando el archivo supera **50MB**, se crea un backup
- Se mantienen los últimos **5 backups**
- Formato de backup: `etl_upsert.log.{timestamp}`

---

## 🔍 Cómo Leer los Logs

### Ver Logs en Tiempo Real

```bash
tail -f /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log
```

### Filtrar por Nivel

```bash
# Solo errores
grep "ERROR" /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log

# Solo tareas
grep "TASK" /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log

# Solo procesos paralelos
grep "PARALLEL\|BATCH" /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log
```

### Filtrar por Tarea Específica

```bash
# Ver todos los logs de una tarea específica (ej: T1)
grep "TASK:T1" /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log
```

### Ver Últimas Líneas

```bash
# Últimas 100 líneas
tail -n 100 /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log

# Últimas 50 líneas con contexto
tail -n 50 /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log | grep -A 5 -B 5 "ERROR"
```

---

## ⚙️ Configuración

### Variables de Entorno

```bash
# Nivel de logging (DEBUG, INFO, WARN, ERROR)
export LOG_LEVEL=INFO

# Directorio de logs
export LOG_DIR=/home/fits/codigo/Desktop/etl_upsert

# Habilitar/deshabilitar consola
export ENABLE_CONSOLE=true

# Habilitar/deshabilitar archivo
export ENABLE_FILE=true
```

### Configuración en Servicio systemd

Editar `/etc/systemd/system/websocket-upsert-client.service`:

```ini
[Service]
Environment="LOG_LEVEL=INFO"
Environment="LOG_DIR=/home/fits/codigo/Desktop/etl_upsert"
Environment="ENABLE_CONSOLE=true"
Environment="ENABLE_FILE=true"
```

---

## 📊 Ejemplos de Logs

### Inicio de Scheduler

```
2024-01-15T10:00:00.000Z INFO       [START] Scheduler ETL Upsert iniciado
  → minMB: 0
  → parallelLimit: 5
  → intervalMs: 5000
  → contexts: CAN, CAS
  → patterns: 23
```

### Escaneo Masivo

```
2024-01-15T10:00:05.123Z INFO       [SCAN] Escaneo masivo completado (generación 1)
  → generation: 1
  → totalPending: 15
  → byContext: {"CAN": 8, "CAS": 7}
  → scanType: BOOT
```

### Lote Paralelo

```
2024-01-15T10:00:10.456Z INFO       [PARALLEL] Procesando lote de 5 tarea(s) en paralelo - Lote de 5 tarea(s)
  → batch: [
      {"ctx": "CAN", "table": "MB51", "file": "MB51_20240115.xlsx"},
      {"ctx": "CAN", "table": "MB5B", "file": "MB5B_20240115.xlsx"},
      ...
    ]
```

### Inicio de Tarea

```
2024-01-15T10:00:10.789Z INFO  [TASK:T1] [TASK_START] Iniciando procesamiento
  → ctx: CAN
  → table: MB51$abc123
  → file: MB51_20240115.xlsx
```

### Finalización de Tarea

```
2024-01-15T10:00:45.123Z INFO  [TASK:T1] [TASK_END] Procesamiento completado exitosamente
  → duration: 34.3s
  → ctx: CAN
  → table: MB51$abc123
  → file: MB51_20240115.xlsx
  → rowsInserted: 1250
  → rowsUpdated: 0
  → table: MB51$abc123
  → finalTable: MB51$def456
```

### Error de Tarea

```
2024-01-15T10:01:00.456Z ERROR [TASK:T2] [TASK_END] Procesamiento falló
  → duration: 5.2s
  → ctx: CAS
  → table: ME5A$xyz789
  → file: ME5A_20240115.xlsx
  → error: Connection timeout
  → stack: Error: Connection timeout
    at getRawConnection (dbMariaService.js:45)
    ...
```

---

## 🎯 Ventajas del Nuevo Sistema

### ✅ Procesos Paralelos Visibles

Cada proceso paralelo tiene su propio identificador (T1, T2, T3...), permitiendo rastrear:
- Qué proceso está ejecutándose
- Cuánto tiempo lleva cada proceso
- Qué archivo está procesando cada proceso
- Errores específicos de cada proceso

### ✅ Formato Legible

- Saltos de línea apropiados
- Información estructurada con indentación
- Timestamps consistentes
- Contexto completo de cada operación

### ✅ Trazabilidad Completa

- Desde el inicio hasta el final de cada tarea
- Progreso de procesamiento
- Errores con contexto completo
- Estadísticas de rendimiento

### ✅ Fácil Debugging

- Filtrar por tarea específica
- Filtrar por nivel de log
- Ver progreso en tiempo real
- Identificar procesos que fallan

---

## 🔄 Migración

Los cambios son **compatibles hacia atrás**. El sistema anterior de `console.error` ha sido reemplazado, pero la funcionalidad se mantiene igual.

### Verificación

Para verificar que el nuevo sistema está funcionando:

```bash
# Verificar que el archivo de log se está creando
ls -lh /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log

# Ver logs recientes
tail -n 50 /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log

# Verificar que hay identificadores de tarea
grep "TASK:" /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log | head -20
```

---

## 📞 Resumen

El nuevo sistema de logs proporciona:

1. **Visibilidad completa** de procesos paralelos
2. **Formato estructurado** con saltos de línea
3. **Trazabilidad** de inicio a fin de cada tarea
4. **Debugging facilitado** con identificadores únicos
5. **Captura mejorada** desde el cliente WebSocket

Los logs ahora son mucho más informativos y fáciles de leer, especialmente cuando hay múltiples procesos ejecutándose en paralelo.


