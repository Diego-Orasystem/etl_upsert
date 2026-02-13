#!/bin/bash
# Script de instalación del cliente WebSocket ETL

set -e

echo "=========================================="
echo "Instalación del Cliente WebSocket ETL"
echo "=========================================="
echo ""

# Colores
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Verificar que estamos como root o con sudo
if [ "$EUID" -ne 0 ]; then 
    echo -e "${YELLOW}Este script requiere permisos de administrador${NC}"
    echo "Ejecuta: sudo $0"
    exit 1
fi

# 1. Instalar dependencias Python
echo -e "${GREEN}[1/6]${NC} Instalando dependencias Python..."
if command -v pip3 &> /dev/null; then
    pip3 install websockets --break-system-packages 2>/dev/null || \
    pip3 install --user websockets 2>/dev/null || \
    python3 -m pip install --user websockets 2>/dev/null || {
        echo -e "${RED}Error: No se pudo instalar websockets automáticamente${NC}"
        echo "Instala manualmente con: pip3 install websockets"
        exit 1
    }
    echo -e "${GREEN}✓${NC} Dependencias instaladas"
else
    echo -e "${RED}Error: pip3 no está instalado${NC}"
    exit 1
fi

# 2. Solicitar IP del servidor origen
echo ""
echo -e "${YELLOW}[2/6]${NC} Configuración del servidor WebSocket"
read -p "Ingresa la IP o hostname del servidor origen (Enter para localhost): " SERVER_IP
SERVER_IP=${SERVER_IP:-localhost}
WS_URL="ws://${SERVER_IP}:8765"
echo -e "${GREEN}✓${NC} URL del servidor: ${WS_URL}"

# 3. Verificar rutas
ETL_DIR="/home/fits/codigo/Desktop/etl_upsert"
CLIENT_SCRIPT="${ETL_DIR}/cliente_websocket_etl.py"

if [ ! -f "$CLIENT_SCRIPT" ]; then
    echo -e "${RED}Error: No se encuentra el script cliente: ${CLIENT_SCRIPT}${NC}"
    exit 1
fi

# Hacer ejecutable
chmod +x "$CLIENT_SCRIPT"
echo -e "${GREEN}✓${NC} Script cliente encontrado y ejecutable"

# 4. Crear archivo de servicio
echo ""
echo -e "${GREEN}[3/6]${NC} Creando archivo de servicio systemd..."

SERVICE_FILE="/etc/systemd/system/websocket-etl-client.service"
cat > "$SERVICE_FILE" << EOF
[Unit]
Description=Cliente WebSocket ETL - Ejecuta análisis cuando se detectan cambios de archivos
After=network.target

[Service]
Type=simple
User=fits
WorkingDirectory=${ETL_DIR}
Environment="WS_SERVER_URL=${WS_URL}"
Environment="ETL_PROJECT_DIR=${ETL_DIR}"
Environment="ETL_ANALYSIS_CMD=node scanProcessingState.js"
Environment="DEBOUNCE_DELAY=2"
Environment="LOG_LEVEL=INFO"
ExecStart=/usr/bin/python3 ${CLIENT_SCRIPT}
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

echo -e "${GREEN}✓${NC} Archivo de servicio creado: ${SERVICE_FILE}"

# 5. Recargar systemd
echo ""
echo -e "${GREEN}[4/6]${NC} Recargando systemd..."
systemctl daemon-reload
echo -e "${GREEN}✓${NC} systemd recargado"

# 6. Habilitar servicio
echo ""
echo -e "${GREEN}[5/6]${NC} Habilitando servicio..."
systemctl enable websocket-etl-client.service
echo -e "${GREEN}✓${NC} Servicio habilitado"

# 7. Iniciar servicio
echo ""
echo -e "${GREEN}[6/6]${NC} Iniciando servicio..."
systemctl start websocket-etl-client.service
sleep 2

# Verificar estado
if systemctl is-active --quiet websocket-etl-client.service; then
    echo -e "${GREEN}✓${NC} Servicio iniciado correctamente"
else
    echo -e "${RED}✗${NC} El servicio no se inició correctamente"
    echo "Ver logs con: sudo journalctl -u websocket-etl-client.service -n 50"
    exit 1
fi

echo ""
echo "=========================================="
echo -e "${GREEN}Instalación completada exitosamente${NC}"
echo "=========================================="
echo ""
echo "Comandos útiles:"
echo "  Ver estado:    sudo systemctl status websocket-etl-client"
echo "  Ver logs:      sudo journalctl -u websocket-etl-client -f"
echo "  Reiniciar:     sudo systemctl restart websocket-etl-client"
echo "  Detener:       sudo systemctl stop websocket-etl-client"
echo ""






