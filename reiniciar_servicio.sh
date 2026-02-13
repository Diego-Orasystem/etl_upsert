#!/bin/bash
# Script para reiniciar el servicio WebSocket con las nuevas configuraciones

set -e

echo "🔄 Reiniciando servicio WebSocket ETL con nuevas configuraciones..."
echo ""

# Copiar el nuevo archivo de servicio
echo "📋 Copiando archivo de servicio actualizado..."
sudo cp /home/fits/codigo/Desktop/etl_upsert/websocket-etl-client.service /etc/systemd/system/websocket-etl-client.service

# Recargar systemd
echo "🔄 Recargando configuración de systemd..."
sudo systemctl daemon-reload

# Reiniciar el servicio
echo "🔄 Reiniciando servicio..."
sudo systemctl restart websocket-etl-client.service

# Esperar un momento
sleep 2

# Verificar estado
echo ""
echo "📊 Estado del servicio:"
sudo systemctl status websocket-etl-client.service --no-pager | head -15

echo ""
echo "📋 Últimas líneas del log:"
sudo journalctl -u websocket-etl-client.service -n 20 --no-pager

echo ""
echo "✅ Servicio reiniciado. Verifica los logs para confirmar que está usando las nuevas configuraciones."
echo ""
echo "Para ver los logs en tiempo real:"
echo "  sudo journalctl -u websocket-etl-client.service -f"


