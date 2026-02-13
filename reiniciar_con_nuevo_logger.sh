#!/bin/bash
# Script para reiniciar los servicios con el nuevo sistema de logs

echo "=========================================="
echo "Reiniciando servicios con nuevo logger"
echo "=========================================="
echo ""

# Reiniciar servicio de upsert
echo "🔄 Reiniciando websocket-upsert-client..."
sudo systemctl restart websocket-upsert-client

if systemctl is-active --quiet websocket-upsert-client; then
    echo "✅ Servicio websocket-upsert-client reiniciado correctamente"
else
    echo "❌ Error al reiniciar websocket-upsert-client"
    sudo systemctl status websocket-upsert-client --no-pager -l
    exit 1
fi

echo ""

# Reiniciar servicio de analysis
echo "🔄 Reiniciando websocket-analysis-client..."
sudo systemctl restart websocket-analysis-client

if systemctl is-active --quiet websocket-analysis-client; then
    echo "✅ Servicio websocket-analysis-client reiniciado correctamente"
else
    echo "❌ Error al reiniciar websocket-analysis-client"
    sudo systemctl status websocket-analysis-client --no-pager -l
    exit 1
fi

echo ""
echo "=========================================="
echo "✅ Servicios reiniciados exitosamente"
echo "=========================================="
echo ""
echo "Los nuevos logs con formato mejorado estarán disponibles en:"
echo "  /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log"
echo ""
echo "Para ver los logs en tiempo real:"
echo "  tail -f /home/fits/codigo/Desktop/etl_upsert/etl_upsert.log"
echo ""


