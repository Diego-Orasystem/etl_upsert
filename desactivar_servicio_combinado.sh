#!/bin/bash
# Script para desactivar y detener el servicio WebSocket combinado

set -e

SERVICE_NAME="websocket-etl-client"

echo "=========================================="
echo "Desactivando servicio WebSocket combinado"
echo "=========================================="

# Verificar si el servicio existe
if ! systemctl list-unit-files | grep -q "$SERVICE_NAME.service"; then
    echo "⚠️ El servicio $SERVICE_NAME no está instalado"
    exit 0
fi

# Detener el servicio si está corriendo
if systemctl is-active --quiet "$SERVICE_NAME.service"; then
    echo "🛑 Deteniendo servicio..."
    sudo systemctl stop "$SERVICE_NAME.service"
else
    echo "ℹ️ El servicio ya está detenido"
fi

# Deshabilitar el servicio
echo "❌ Deshabilitando servicio..."
sudo systemctl disable "$SERVICE_NAME.service"

# Verificar estado
echo ""
echo "📊 Estado del servicio:"
sudo systemctl status "$SERVICE_NAME.service" --no-pager -l || true

echo ""
echo "=========================================="
echo "✅ Servicio combinado desactivado"
echo "=========================================="
echo ""
echo "Ahora puedes usar los servicios independientes:"
echo "  - websocket-analysis-client (para etl_analysis)"
echo "  - websocket-upsert-client (para etl_upsert)"
echo ""


