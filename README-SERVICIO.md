# Guía de Instalación del Servicio ETL-Upsert

Este documento explica cómo instalar y configurar el servicio ETL para que se ejecute automáticamente y monitoree el servidor SFTP por archivos nuevos.

## 📋 Requisitos Previos

- Node.js >= 18.0.0 instalado
- Sistema Linux con systemd
- Permisos de administrador (sudo)
- Dependencias del proyecto instaladas (`npm install`)

## 🚀 Instalación Rápida

### Paso 1: Preparar el entorno

```bash
cd /home/fits/codigo-fuente/etl_upsert

# Instalar dependencias si no están instaladas
npm install

# Hacer ejecutable el script de inicio
chmod +x start-service.sh
```

### Paso 2: Configurar el servicio (Opcional - Usuario Específico)

Si quieres ejecutar el servicio con un usuario específico (recomendado para producción):

```bash
# Crear usuario y grupo para el servicio
sudo useradd -r -s /bin/false etl-user
sudo groupadd etl-group
sudo usermod -a -G etl-group etl-user

# Ajustar permisos del directorio
sudo chown -R etl-user:etl-group /home/fits/codigo-fuente/etl_upsert
```

**Nota:** Si prefieres usar tu usuario actual, edita `etl-upsert.service` y comenta las líneas `User=` y `Group=`.

### Paso 3: Editar el archivo de servicio

Edita el archivo `etl-upsert.service` y ajusta:

- `WorkingDirectory`: Ruta completa al directorio del proyecto
- `User` y `Group`: Tu usuario o comenta estas líneas
- Variables de entorno según tu configuración

### Paso 4: Instalar el servicio

```bash
# Ejecutar el script de instalación
sudo ./install-service.sh
```

O manualmente:

```bash
# Copiar el archivo de servicio
sudo cp etl-upsert.service /etc/systemd/system/

# Recargar systemd
sudo systemctl daemon-reload

# Habilitar inicio automático
sudo systemctl enable etl-upsert.service
```

### Paso 5: Iniciar el servicio

```bash
# Iniciar el servicio
sudo systemctl start etl-upsert.service

# Verificar estado
sudo systemctl status etl-upsert.service
```

## 📝 Comandos Útiles

### Gestión del Servicio

```bash
# Iniciar
sudo systemctl start etl-upsert

# Detener
sudo systemctl stop etl-upsert

# Reiniciar
sudo systemctl restart etl-upsert

# Ver estado
sudo systemctl status etl-upsert

# Habilitar inicio automático
sudo systemctl enable etl-upsert

# Deshabilitar inicio automático
sudo systemctl disable etl-upsert
```

### Ver Logs

```bash
# Logs del sistema (journalctl)
sudo journalctl -u etl-upsert -f

# Logs del script (archivos en logs/)
tail -f logs/service-$(date +%Y%m%d).log

# Logs de errores
tail -f logs/error-$(date +%Y%m%d).log

# Últimas 100 líneas
sudo journalctl -u etl-upsert -n 100
```

### Usar el Script Directamente (sin systemd)

También puedes usar el script directamente sin systemd:

```bash
# Iniciar
./start-service.sh start

# Detener
./start-service.sh stop

# Reiniciar
./start-service.sh restart

# Ver estado
./start-service.sh status

# Ver logs en tiempo real
./start-service.sh logs
```

## ⚙️ Configuración

### Variables de Entorno

Puedes configurar el servicio mediante variables de entorno en el archivo `etl-upsert.service`:

```ini
Environment="EXCEL_AUTO_INTERVAL_MS=5000"      # Intervalo entre ejecuciones (ms)
Environment="EXCEL_AUTO_PARALLEL=5"            # Archivos procesados en paralelo
Environment="EXCEL_AUTO_MIN_MB=0"              # Tamaño mínimo del archivo (MB)
Environment="LOG_DIR=/ruta/a/logs"              # Directorio de logs
```

### Variables del Script

El script `start-service.sh` también acepta variables de entorno:

```bash
export MAX_RESTARTS=10        # Máximo de reinicios automáticos
export RESTART_DELAY=5        # Segundos entre reinicios
export LOG_DIR=/ruta/a/logs   # Directorio de logs
```

## 🔧 Solución de Problemas

### El servicio no inicia

1. Verifica los logs:
   ```bash
   sudo journalctl -u etl-upsert -n 50
   ```

2. Verifica que Node.js esté instalado:
   ```bash
   node --version
   ```

3. Verifica permisos:
   ```bash
   ls -la start-service.sh
   chmod +x start-service.sh
   ```

4. Verifica que las dependencias estén instaladas:
   ```bash
   ls -la node_modules
   npm install
   ```

### El servicio se reinicia constantemente

1. Revisa los logs de error:
   ```bash
   tail -f logs/error-*.log
   ```

2. Verifica la configuración de la base de datos y SFTP

3. Verifica que el usuario tenga permisos necesarios

### Verificar que el servicio está monitoreando

```bash
# Ver logs en tiempo real
sudo journalctl -u etl-upsert -f

# Deberías ver mensajes como:
# [timestamp][MAIN] scheduler activo (MIN_MB=0MB, PARALLEL_LIMIT=5)
# [timestamp][BOOT] escaneo masivo listo (gen=1) → pendientes=X
```

## 🔄 Reinicio Automático

El servicio está configurado para:

- **Reiniciarse automáticamente** si se cae (systemd `Restart=always`)
- **Reiniciarse hasta 10 veces** si falla (configurable en el script)
- **Esperar 10 segundos** entre reinicios (configurable en systemd)
- **Esperar 5 segundos** entre reinicios del script (si falla Node.js)

## 📊 Monitoreo

### Verificar que está funcionando

```bash
# Estado del servicio
sudo systemctl status etl-upsert

# Procesos relacionados
ps aux | grep excelAutoStorage

# Uso de recursos
top -p $(pgrep -f excelAutoStorage)
```

### Métricas

El servicio genera logs que puedes analizar:

- Archivos procesados: busca `[✔]` en los logs
- Errores: busca `[ERROR]` en los logs
- Progreso: busca `[SUM]` para ver contadores de progreso

## 🛡️ Seguridad

- El servicio se ejecuta con usuario no privilegiado (recomendado)
- Los logs se almacenan localmente
- Las credenciales de BD y SFTP deben estar en variables de entorno o archivos de configuración seguros

## 📞 Soporte

Si encuentras problemas:

1. Revisa los logs del sistema: `sudo journalctl -u etl-upsert`
2. Revisa los logs del script: `tail -f logs/service-*.log`
3. Verifica la configuración en `etl-upsert.service`
4. Verifica que todas las dependencias estén instaladas
