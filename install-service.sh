#!/bin/bash
# install-service.sh
# Script para instalar el servicio systemd

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_FILE="$SCRIPT_DIR/etl-upsert.service"
SYSTEMD_DIR="/etc/systemd/system"
SERVICE_NAME="etl-upsert.service"

# Colores
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo -e "${GREEN}=== Instalador del Servicio ETL-Upsert ===${NC}\n"

# Verificar que se ejecuta como root
if [ "$EUID" -ne 0 ]; then 
    echo -e "${RED}Error: Este script debe ejecutarse como root (usa sudo)${NC}"
    exit 1
fi

# Verificar que existe el archivo de servicio
if [ ! -f "$SERVICE_FILE" ]; then
    echo -e "${RED}Error: No se encuentra el archivo $SERVICE_FILE${NC}"
    exit 1
fi

# Verificar que existe el script de inicio
if [ ! -f "$SCRIPT_DIR/start-service.sh" ]; then
    echo -e "${RED}Error: No se encuentra el script start-service.sh${NC}"
    exit 1
fi

# Hacer ejecutable el script de inicio
chmod +x "$SCRIPT_DIR/start-service.sh"
echo -e "${GREEN}✓ Script de inicio hecho ejecutable${NC}"

# Copiar el archivo de servicio
echo -e "${YELLOW}Copiando archivo de servicio a $SYSTEMD_DIR...${NC}"
cp "$SERVICE_FILE" "$SYSTEMD_DIR/$SERVICE_NAME"

# Ajustar permisos
chmod 644 "$SYSTEMD_DIR/$SERVICE_NAME"
echo -e "${GREEN}✓ Archivo de servicio copiado${NC}"

# Recargar systemd
echo -e "${YELLOW}Recargando systemd...${NC}"
systemctl daemon-reload
echo -e "${GREEN}✓ Systemd recargado${NC}"

# Habilitar el servicio
echo -e "${YELLOW}Habilitando servicio para inicio automático...${NC}"
systemctl enable "$SERVICE_NAME"
echo -e "${GREEN}✓ Servicio habilitado${NC}"

echo -e "\n${GREEN}=== Instalación completada ===${NC}\n"
echo "Comandos útiles:"
echo "  Iniciar servicio:    sudo systemctl start $SERVICE_NAME"
echo "  Detener servicio:    sudo systemctl stop $SERVICE_NAME"
echo "  Reiniciar servicio:  sudo systemctl restart $SERVICE_NAME"
echo "  Ver estado:         sudo systemctl status $SERVICE_NAME"
echo "  Ver logs:            sudo journalctl -u $SERVICE_NAME -f"
echo "  Ver logs del script: tail -f $SCRIPT_DIR/logs/service-*.log"
echo ""
echo -e "${YELLOW}IMPORTANTE:${NC}"
echo "1. Edita $SYSTEMD_DIR/$SERVICE_NAME y ajusta:"
echo "   - User y Group (o comenta esas líneas si usas tu usuario actual)"
echo "   - WorkingDirectory"
echo "   - Variables de entorno"
echo ""
echo "2. Crea el usuario y grupo si es necesario:"
echo "   sudo useradd -r -s /bin/false etl-user"
echo "   sudo groupadd etl-group"
echo "   sudo usermod -a -G etl-group etl-user"
echo ""
echo "3. Ajusta permisos del directorio:"
echo "   sudo chown -R etl-user:etl-group $SCRIPT_DIR"
echo ""
echo "4. Luego inicia el servicio:"
echo "   sudo systemctl start $SERVICE_NAME"
