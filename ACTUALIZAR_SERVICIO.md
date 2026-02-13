# 🔄 Actualizar Servicio WebSocket ETL

El servicio está corriendo con la configuración antigua. Para actualizarlo con las nuevas versiones:

## Opción 1: Usar el script automático (Recomendado)

```bash
cd /home/fits/codigo/Desktop/etl_upsert
./reiniciar_servicio.sh
```

## Opción 2: Manual

```bash
# 1. Copiar el nuevo archivo de servicio
sudo cp /home/fits/codigo/Desktop/etl_upsert/websocket-etl-client.service /etc/systemd/system/websocket-etl-client.service

# 2. Recargar systemd
sudo systemctl daemon-reload

# 3. Reiniciar el servicio
sudo systemctl restart websocket-etl-client.service

# 4. Verificar estado
sudo systemctl status websocket-etl-client.service

# 5. Ver logs
sudo journalctl -u websocket-etl-client.service -f
```

## Cambios aplicados

- ✅ `ETL_ANALYSIS_DIR`: Directorio de etl_analysis
- ✅ `ETL_UPSERT_DIR`: Directorio de etl_upsert  
- ✅ `ETL_ANALYSIS_CMD`: `node excelAutoKNFO.js` (nuevo)
- ✅ `ETL_UPSERT_CMD`: `node excelAutoStorage.js`
- ✅ `EXECUTION_MODE`: `analysis` (solo ejecuta etl_analysis)
- ✅ `BATCH_DELAY`: 5 segundos (agrupación de cambios)

## Verificación

Después de reiniciar, verifica en los logs que aparezca:

```
Modo de ejecución: analysis
Directorio etl_analysis: /home/fits/codigo/Desktop/etl_analysis
Comando analysis: node excelAutoKNFO.js
```

Si ves `scanProcessingState.js` en los logs, significa que aún está usando la versión antigua.
