# Instalación del Cliente WebSocket ETL

Este documento explica cómo instalar y configurar el cliente WebSocket que ejecuta automáticamente el análisis ETL cuando se detectan cambios en los archivos.

## Requisitos Previos

1. **Python 3.7+** instalado
2. **Node.js 18+** instalado (para ejecutar el análisis)
3. **Conexión de red** al servidor origen con el File Monitor

## Instalación

### 1. Instalar Dependencias Python

```bash
pip3 install websockets
```

O si usas un entorno virtual:

```bash
python3 -m venv venv
source venv/bin/activate
pip install websockets
```

### 2. Configurar el Cliente

Edita el archivo `cliente_websocket_etl.py` o usa variables de entorno:

```bash
# URL del servidor WebSocket (cambiar por la IP real)
export WS_SERVER_URL="ws://192.168.1.100:8765"

# Directorio del proyecto ETL
export ETL_PROJECT_DIR="/home/fits/codigo/Desktop/etl_upsert"

# Comando a ejecutar cuando se detecten cambios
export ETL_ANALYSIS_CMD="node scanProcessingState.js"

# Delay de debounce (segundos de espera antes de ejecutar)
export DEBOUNCE_DELAY=2

# Nivel de logging
export LOG_LEVEL="INFO"
```

### 3. Hacer Ejecutable el Script

```bash
chmod +x cliente_websocket_etl.py
```

## Uso

### Ejecución Manual

```bash
# Usar configuración por defecto
python3 cliente_websocket_etl.py

# Especificar URL del servidor
python3 cliente_websocket_etl.py --url ws://192.168.1.100:8765

# Especificar directorio y comando
python3 cliente_websocket_etl.py \
  --etl-dir /home/fits/codigo/Desktop/etl_upsert \
  --etl-cmd "node scanProcessingState.js"

# Ver todas las opciones
python3 cliente_websocket_etl.py --help
```

### Ejecución como Servicio (systemd)

1. **Editar el archivo de servicio:**

```bash
sudo nano /etc/systemd/system/websocket-etl-client.service
```

2. **Copiar el contenido de `websocket-etl-client.service`** y ajustar:
   - `User`: Tu usuario
   - `WS_SERVER_URL`: IP del servidor origen
   - Rutas según tu instalación

3. **Habilitar e iniciar el servicio:**

```bash
# Recargar systemd
sudo systemctl daemon-reload

# Habilitar para que inicie al arrancar
sudo systemctl enable websocket-etl-client

# Iniciar el servicio
sudo systemctl start websocket-etl-client

# Ver estado
sudo systemctl status websocket-etl-client

# Ver logs
sudo journalctl -u websocket-etl-client -f
```

## Configuración Avanzada

### Cambiar el Comando de Análisis

Puedes ejecutar diferentes comandos según tus necesidades:

```bash
# Opción 1: Solo escanear estado (rápido)
export ETL_ANALYSIS_CMD="node scanProcessingState.js"

# Opción 2: Proceso completo de auto-storage
export ETL_ANALYSIS_CMD="node excelAutoStorage.js"

# Opción 3: Comando personalizado
export ETL_ANALYSIS_CMD="node mi_script_personalizado.js"
```

### Ajustar el Debounce

El debounce evita ejecutar el análisis múltiples veces cuando hay muchos cambios seguidos:

```bash
# Esperar 5 segundos después del último cambio
export DEBOUNCE_DELAY=5

# O al ejecutar:
python3 cliente_websocket_etl.py --debounce 5
```

### Niveles de Logging

```bash
# DEBUG: Muestra todo (muy verboso)
export LOG_LEVEL=DEBUG

# INFO: Muestra información normal (recomendado)
export LOG_LEVEL=INFO

# WARNING: Solo advertencias y errores
export LOG_LEVEL=WARNING

# ERROR: Solo errores
export LOG_LEVEL=ERROR
```

## Verificación

### Verificar Conexión

El cliente mostrará mensajes cuando se conecte:

```
✅ Conectado al servidor de monitoreo
   Esperando cambios en archivos: .xlsx, .knfo, .meta
```

### Verificar Ejecución

Cuando se detecte un cambio, verás:

```
📄 Archivo nuevo detectado: /home/fits/lek-files/can/.../archivo.xlsx
Ejecutando análisis ETL para 1 archivo(s) cambiado(s)
Análisis ETL ejecutado exitosamente
```

### Ver Logs

```bash
# Logs del archivo
tail -f websocket_etl_client.log

# Logs del servicio (si está como servicio)
sudo journalctl -u websocket-etl-client -f
```

## Solución de Problemas

### Error: "websockets no está instalado"

```bash
pip3 install websockets
```

### Error: "No se puede conectar al servidor"

1. Verificar que el servidor WebSocket esté ejecutándose
2. Verificar que el puerto 8765 esté abierto
3. Verificar la URL (debe ser `ws://IP:8765`, no `http://`)

```bash
# Probar conexión
telnet IP_SERVIDOR 8765
```

### Error: "El directorio ETL no existe"

Verificar que la ruta en `ETL_PROJECT_DIR` sea correcta:

```bash
ls -la /home/fits/codigo/Desktop/etl_upsert
```

### El análisis no se ejecuta

1. Verificar que se están recibiendo eventos (ver logs)
2. Verificar que las extensiones coincidan (`.xlsx`, `.knfo`, `.meta`)
3. Verificar que el comando Node.js funcione manualmente:

```bash
cd /home/fits/codigo/Desktop/etl_upsert
node scanProcessingState.js
```

## Estadísticas

El cliente muestra estadísticas cuando se detiene (Ctrl+C):

```
============================================================
ESTADÍSTICAS DEL CLIENTE
============================================================
Eventos recibidos: 15
Análisis ejecutados: 3
Errores: 0
Última ejecución: 2025-11-28T10:30:45.123456
============================================================
```

## Notas Importantes

- El cliente usa **debounce** para evitar ejecutar el análisis múltiples veces cuando hay muchos cambios seguidos
- Solo procesa archivos con extensiones: `.xlsx`, `.knfo`, `.meta`
- El análisis se ejecuta con un timeout de 5 minutos
- El cliente se reconecta automáticamente si se pierde la conexión






