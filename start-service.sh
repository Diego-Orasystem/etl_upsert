#!/bin/bash
# start-service.sh
# Script de inicio robusto para el servicio ETL de procesamiento de Excel
# Este script maneja reinicios automáticos y logging

set -euo pipefail

# Colores para output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Directorio del script (donde está este archivo)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Configuración
SERVICE_NAME="etl-upsert"
LOG_DIR="${LOG_DIR:-$SCRIPT_DIR/logs}"
MAX_RESTARTS="${MAX_RESTARTS:-10}"
RESTART_DELAY="${RESTART_DELAY:-5}"
PID_FILE="${PID_FILE:-$SCRIPT_DIR/.etl-upsert.pid}"

# Crear directorio de logs si no existe
mkdir -p "$LOG_DIR"

# Archivo de log con timestamp
LOG_FILE="$LOG_DIR/service-$(date +%Y%m%d).log"
ERROR_LOG="$LOG_DIR/error-$(date +%Y%m%d).log"

# Función de logging
log() {
    local level=$1
    shift
    local message="$*"
    local timestamp=$(date '+%Y-%m-%d %H:%M:%S')
    echo "[$timestamp][$level] $message" | tee -a "$LOG_FILE"
    
    if [ "$level" = "ERROR" ]; then
        echo "[$timestamp][$level] $message" >> "$ERROR_LOG"
    fi
}

# Función para verificar si Node.js está disponible
check_node() {
    if ! command -v node &> /dev/null; then
        log "ERROR" "Node.js no está instalado o no está en el PATH"
        return 1
    fi
    
    local node_version=$(node --version)
    log "INFO" "Node.js versión: $node_version"
    return 0
}

# Función para verificar dependencias
check_dependencies() {
    log "INFO" "Verificando dependencias..."
    
    if [ ! -f "package.json" ]; then
        log "ERROR" "package.json no encontrado en $SCRIPT_DIR"
        return 1
    fi
    
    if [ ! -d "node_modules" ]; then
        log "WARN" "node_modules no encontrado. Ejecutando npm install..."
        npm install
        if [ $? -ne 0 ]; then
            log "ERROR" "Error al instalar dependencias"
            return 1
        fi
    fi
    
    log "INFO" "Dependencias verificadas"
    return 0
}

# Función para detener el servicio
stop_service() {
    if [ -f "$PID_FILE" ]; then
        local pid=$(cat "$PID_FILE")
        if kill -0 "$pid" 2>/dev/null; then
            log "INFO" "Deteniendo proceso $pid..."
            kill -TERM "$pid" 2>/dev/null || true
            sleep 2
            if kill -0 "$pid" 2>/dev/null; then
                log "WARN" "Proceso no terminó, forzando terminación..."
                kill -KILL "$pid" 2>/dev/null || true
            fi
        fi
        rm -f "$PID_FILE"
    fi
}

# Función para manejar señales
cleanup() {
    log "INFO" "Recibida señal de terminación. Deteniendo servicio..."
    stop_service
    exit 0
}

trap cleanup SIGTERM SIGINT

# Función principal de ejecución
run_service() {
    local restart_count=0
    
    while [ $restart_count -lt $MAX_RESTARTS ]; do
        log "INFO" "Iniciando $SERVICE_NAME (intento $((restart_count + 1))/$MAX_RESTARTS)..."
        
        # Verificar Node.js antes de cada inicio
        if ! check_node; then
            log "ERROR" "Node.js no disponible. Esperando $RESTART_DELAY segundos antes de reintentar..."
            sleep $RESTART_DELAY
            restart_count=$((restart_count + 1))
            continue
        fi
        
        # Iniciar el servicio
        log "INFO" "Ejecutando: node excelAutoStorage.js"
        node excelAutoStorage.js >> "$LOG_FILE" 2>> "$ERROR_LOG" &
        local service_pid=$!
        echo $service_pid > "$PID_FILE"
        
        log "INFO" "Servicio iniciado con PID: $service_pid"
        
        # Esperar a que el proceso termine
        wait $service_pid
        local exit_code=$?
        
        log "WARN" "El proceso terminó con código de salida: $exit_code"
        
        # Si salió con código 0, no reiniciar (terminación normal)
        if [ $exit_code -eq 0 ]; then
            log "INFO" "Servicio terminado normalmente"
            break
        fi
        
        # Incrementar contador de reinicios
        restart_count=$((restart_count + 1))
        
        if [ $restart_count -ge $MAX_RESTARTS ]; then
            log "ERROR" "Se alcanzó el límite de reinicios ($MAX_RESTARTS). Deteniendo servicio."
            break
        fi
        
        log "WARN" "Reiniciando en $RESTART_DELAY segundos..."
        sleep $RESTART_DELAY
    done
    
    stop_service
    log "INFO" "Servicio detenido"
}

# Función para mostrar estado
status() {
    if [ -f "$PID_FILE" ]; then
        local pid=$(cat "$PID_FILE")
        if kill -0 "$pid" 2>/dev/null; then
            echo -e "${GREEN}Servicio en ejecución (PID: $pid)${NC}"
            return 0
        else
            echo -e "${YELLOW}Archivo PID existe pero el proceso no está corriendo${NC}"
            rm -f "$PID_FILE"
            return 1
        fi
    else
        echo -e "${RED}Servicio no está en ejecución${NC}"
        return 1
    fi
}

# Función principal
main() {
    local command="${1:-start}"
    
    case "$command" in
        start)
            log "INFO" "=== Iniciando $SERVICE_NAME ==="
            log "INFO" "Directorio de trabajo: $SCRIPT_DIR"
            log "INFO" "Logs: $LOG_FILE"
            log "INFO" "Errores: $ERROR_LOG"
            
            if ! check_dependencies; then
                log "ERROR" "Error en verificación de dependencias"
                exit 1
            fi
            
            # Verificar si ya está corriendo
            if [ -f "$PID_FILE" ]; then
                local pid=$(cat "$PID_FILE")
                if kill -0 "$pid" 2>/dev/null; then
                    log "WARN" "El servicio ya está en ejecución (PID: $pid)"
                    exit 1
                else
                    rm -f "$PID_FILE"
                fi
            fi
            
            run_service
            ;;
        stop)
            log "INFO" "Deteniendo $SERVICE_NAME..."
            stop_service
            log "INFO" "Servicio detenido"
            ;;
        restart)
            log "INFO" "Reiniciando $SERVICE_NAME..."
            stop_service
            sleep 2
            "$0" start
            ;;
        status)
            status
            ;;
        logs)
            if [ -f "$LOG_FILE" ]; then
                tail -f "$LOG_FILE"
            else
                echo "No hay archivo de log disponible"
            fi
            ;;
        *)
            echo "Uso: $0 {start|stop|restart|status|logs}"
            echo ""
            echo "Comandos:"
            echo "  start   - Inicia el servicio"
            echo "  stop    - Detiene el servicio"
            echo "  restart - Reinicia el servicio"
            echo "  status  - Muestra el estado del servicio"
            echo "  logs    - Muestra los logs en tiempo real"
            exit 1
            ;;
    esac
}

main "$@"
