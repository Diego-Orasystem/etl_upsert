#!/bin/bash
# Script de instalación rápida del servicio WebSocket ETL

set -e

echo "=========================================="
echo "Instalando Servicio WebSocket ETL"
echo "=========================================="
echo ""

# Verificar que estamos como root o con sudo
if [ "$EUID" -ne 0 ]; then 
    echo "Este script requiere permisos de administrador"
    echo "Ejecuta: sudo $0"
    exit 1
fi

ETL_DIR="/home/fits/codigo/Desktop/etl_upsert"
SERVICE_FILE="/etc/systemd/system/websocket-etl-client.service"

# Solicitar IP del servidor
echo "Configuración del servidor WebSocket:"
read -p "Ingresa la IP del servidor origen (Enter para localhost): " SERVER_IP
SERVER_IP=${SERVER_IP:-localhost}
WS_URL="ws://${SERVER_IP}:8765"
echo "URL configurada: ${WS_URL}"
echo ""

# Crear archivo de servicio
echo "Creando archivo de servicio..."
cat > "$SERVICE_FILE" << EOF
[Unit]
Description=Cliente WebSocket ETL - Ejecuta análisis cuando se detectan cambios de archivos
After=network.target

[Service]
Type=simple
User=fits
WorkingDirectory=${ETL_DIR}
Environment="WS_SERVER_URL=${WS_URL}"
Environment="ETL_ANALYSIS_DIR=/home/fits/codigo/Desktop/etl_analysis"
Environment="ETL_UPSERT_DIR=${ETL_DIR}"
Environment="ETL_ANALYSIS_CMD=node excelAutoKNFO.js"
Environment="ETL_UPSERT_CMD=node excelAutoStorage.js"
Environment="EXECUTION_MODE=analysis"
Environment="BATCH_DELAY=5"
Environment="LOG_LEVEL=INFO"
ExecStart=/usr/bin/python3 ${ETL_DIR}/cliente_websocket_etl.py
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

echo "✓ Archivo de servicio creado"
echo ""

# Recargar systemd
echo "Recargando systemd..."
systemctl daemon-reload
echo "✓ systemd recargado"
echo ""

# Habilitar servicio
echo "Habilitando servicio..."
systemctl enable websocket-etl-client.service
echo "✓ Servicio habilitado"
echo ""

# Iniciar servicio
echo "Iniciando servicio..."
systemctl start websocket-etl-client.service
sleep 2
echo "✓ Servicio iniciado"
echo ""

# Verificar estado
echo "Verificando estado..."
if systemctl is-active --quiet websocket-etl-client.service; then
    echo "✓ Servicio está ACTIVO y funcionando"
    echo ""
    echo "=========================================="
    echo "✓ INSTALACIÓN COMPLETADA EXITOSAMENTE"
    echo "=========================================="
    echo ""
    echo "Ver logs con:"
    echo "  sudo journalctl -u websocket-etl-client -f"
    echo ""
    echo "Ver estado con:"
    echo "  sudo systemctl status websocket-etl-client"
    echo ""
else
    echo "✗ El servicio no se inició correctamente"
    echo ""
    echo "Ver logs de error:"
    echo "  sudo journalctl -u websocket-etl-client -n 50"
    exit 1
fi




