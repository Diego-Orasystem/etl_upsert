#!/usr/bin/env python3
"""
Cliente WebSocket para ejecutar etl_analysis cuando se detectan cambios de archivos.

Este cliente se conecta al servidor de monitoreo y ejecuta el proceso de análisis
automáticamente cuando se detectan cambios en archivos (.xlsx, .knfo, .meta).
"""

import asyncio
import json
import logging
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Optional

try:
    import websockets
except ImportError:
    print("Error: websockets no está instalado. Instala con: pip install websockets")
    sys.exit(1)

# ═══════════════════════════════════════════════════════════════
# CONFIGURACIÓN
# ═══════════════════════════════════════════════════════════════

# URL del servidor WebSocket (cambiar por la IP/hostname del servidor origen)
WS_SERVER_URL = os.getenv("WS_SERVER_URL", "ws://servidor_origen:8765")

# Directorios de los proyectos ETL
ETL_UPSERT_DIR = os.getenv("ETL_UPSERT_DIR", "/home/fits/codigo/Desktop/etl_upsert")
ETL_ANALYSIS_DIR = os.getenv("ETL_ANALYSIS_DIR", "/home/fits/codigo/Desktop/etl_analysis")

# Comandos para ejecutar los procesos
# etl_analysis: Genera .knfo y .meta desde .xlsx
ETL_ANALYSIS_CMD = os.getenv("ETL_ANALYSIS_CMD", "node excelAutoKNFO.js")

# etl_upsert: Procesa archivos con .knfo/.meta y carga en BD
ETL_UPSERT_CMD = os.getenv("ETL_UPSERT_CMD", "node excelAutoStorage.js")

# Modo de ejecución
# 'smart': Detecta qué proceso necesita ejecutarse según los archivos
#   - .xlsx → Solo etl_analysis (genera .knfo/.meta)
#   - .knfo/.meta → Solo etl_upsert (archivos listos para BD)
#   - NOTA: etl_upsert es pesado, solo ejecutarlo cuando hay archivos listos
# 'analysis': Solo ejecuta etl_analysis (recomendado si etl_upsert corre como servicio)
# 'upsert': Solo ejecuta etl_upsert
# 'both': Ejecuta ambos siempre (no recomendado, puede ser muy pesado)
EXECUTION_MODE = os.getenv("EXECUTION_MODE", "analysis")  # Cambiado a 'analysis' por defecto

# Intervalos de tiempo
RECONNECT_DELAY = int(os.getenv("RECONNECT_DELAY", "5"))  # Segundos antes de reintentar
PING_INTERVAL = int(os.getenv("PING_INTERVAL", "30"))  # Segundos entre pings

# Agrupación: esperar N segundos acumulando cambios antes de ejecutar
# Agrupa todos los cambios durante este tiempo y ejecuta una sola vez
BATCH_DELAY = int(os.getenv("BATCH_DELAY", "5"))  # Segundos de agrupación

# Extensiones de archivos a procesar
PROCESS_EXTENSIONS = ['.xlsx', '.knfo', '.meta']

# Configurar logging
LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO")
logging.basicConfig(
    level=getattr(logging, LOG_LEVEL),
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        logging.FileHandler('websocket_etl_client.log'),
        logging.StreamHandler(sys.stdout)
    ]
)
logger = logging.getLogger(__name__)

# ═══════════════════════════════════════════════════════════════
# CLASE PRINCIPAL
# ═══════════════════════════════════════════════════════════════

class ETLWebSocketClient:
    """Cliente WebSocket que ejecuta etl_analysis y/o etl_upsert según corresponda."""

    def __init__(self, server_url: str, etl_upsert_dir: str, etl_analysis_dir: str, 
                 etl_upsert_cmd: str, etl_analysis_cmd: str, execution_mode: str = "smart"):
        self.server_url = server_url
        self.etl_upsert_dir = Path(etl_upsert_dir)
        self.etl_analysis_dir = Path(etl_analysis_dir)
        self.etl_upsert_cmd = etl_upsert_cmd
        self.etl_analysis_cmd = etl_analysis_cmd
        self.execution_mode = execution_mode
        self.running = False
        self.websocket: Optional[websockets.WebSocketServerProtocol] = None
        
        # Agrupación: acumular cambios durante BATCH_DELAY segundos
        self.last_change_time = None
        self.batch_task: Optional[asyncio.Task] = None
        self.pending_changes = set()  # Set de archivos que han cambiado
        self.batch_timer_running = False
        
        # Estadísticas
        self.stats = {
            'events_received': 0,
            'analysis_executed': 0,
            'upsert_executed': 0,
            'both_executed': 0,
            'errors': 0,
            'last_execution': None
        }


    async def batched_execute(self):
        """Ejecuta los procesos ETL después de acumular cambios durante BATCH_DELAY segundos."""
        batch_delay = int(os.getenv("BATCH_DELAY", "5"))
        
        # Esperar el tiempo de agrupación
        await asyncio.sleep(batch_delay)
        
        # Verificar si hay cambios pendientes
        if self.pending_changes:
            files_to_process = self.pending_changes.copy()
            count = len(files_to_process)
            self.pending_changes.clear()
            self.batch_timer_running = False
            
            logger.info(f"📦 Ejecutando procesos ETL agrupados para {count} archivo(s) cambiado(s)")
            await self.execute_etl_processes(files_to_process)
        else:
            self.batch_timer_running = False

    async def schedule_analysis(self, file_path: str):
        """
        Agrupa el archivo para análisis. Si no hay timer corriendo, inicia uno.
        Todos los cambios durante BATCH_DELAY segundos se ejecutarán juntos.
        
        Args:
            file_path: Ruta del archivo que cambió
        """
        self.pending_changes.add(file_path)
        self.last_change_time = datetime.now()
        
        # Si ya hay un timer corriendo, solo agregamos el archivo a la lista
        # No reiniciamos el timer (esto permite agrupar todos los cambios)
        if not self.batch_timer_running:
            self.batch_timer_running = True
            batch_delay = int(os.getenv("BATCH_DELAY", "5"))
            logger.debug(f"📦 Iniciando agrupación de cambios (esperando {batch_delay}s para más cambios)")
            
            # Crear nueva tarea que esperará BATCH_DELAY segundos
            self.batch_task = asyncio.create_task(self.batched_execute())
        else:
            # Timer ya está corriendo, solo agregamos este archivo
            logger.debug(f"📦 Archivo agregado al lote actual ({len(self.pending_changes)} archivo(s) en espera)")

    async def process_file_event(self, event_data: dict):
        """
        Procesa un evento de cambio de archivo.
        
        Args:
            event_data: Diccionario con información del evento
        """
        event_type = event_data.get("event")
        file_path = event_data.get("file_path", "")
        extension = event_data.get("extension", "")
        file_info = event_data.get("file_info")
        
        self.stats['events_received'] += 1
        
        # Solo procesar eventos de archivos relevantes
        if extension not in PROCESS_EXTENSIONS:
            logger.debug(f"Extensión {extension} ignorada (no está en {PROCESS_EXTENSIONS})")
            return
        
        # Procesar según el tipo de evento
        if event_type == "file_created":
            logger.info(f"📄 Archivo nuevo detectado: {file_path}")
            await self.schedule_analysis(file_path)
            
        elif event_type == "file_modified":
            logger.info(f"✏️ Archivo modificado detectado: {file_path}")
            await self.schedule_analysis(file_path)
            
        elif event_type == "file_deleted":
            logger.info(f"🗑️ Archivo eliminado detectado: {file_path}")
            # También ejecutar análisis cuando se elimina un archivo
            await self.schedule_analysis(file_path)
            
        elif event_type == "connected":
            logger.info("✅ Conectado al servidor de monitoreo")
            logger.info(f"   Esperando cambios en archivos: {', '.join(PROCESS_EXTENSIONS)}")
            
        elif event_type == "pong":
            logger.debug("Pong recibido del servidor")
        else:
            logger.debug(f"Evento desconocido: {event_type}")

    async def connect(self):
        """Conecta al servidor WebSocket."""
        while self.running:
            try:
                logger.info(f"🔌 Conectando a {self.server_url}...")
                async with websockets.connect(
                    self.server_url,
                    ping_interval=PING_INTERVAL,
                    ping_timeout=10
                ) as websocket:
                    self.websocket = websocket
                    logger.info("✅ Conectado exitosamente")
                    
                    # Enviar ping periódico
                    ping_task = asyncio.create_task(self.send_ping_loop())
                    
                    # Escuchar mensajes
                    async for message in websocket:
                        try:
                            event_data = json.loads(message)
                            await self.process_file_event(event_data)
                        except json.JSONDecodeError as e:
                            logger.error(f"Error decodificando mensaje: {e}")
                        except Exception as e:
                            logger.error(f"Error procesando evento: {e}", exc_info=True)
                    
                    ping_task.cancel()
                    
            except websockets.exceptions.ConnectionClosed:
                logger.warning("⚠️ Conexión cerrada por el servidor")
                if self.running:
                    logger.info(f"🔄 Reintentando en {RECONNECT_DELAY} segundos...")
                    await asyncio.sleep(RECONNECT_DELAY)
            
            except Exception as e:
                logger.error(f"❌ Error de conexión: {e}")
                if self.running:
                    logger.info(f"🔄 Reintentando en {RECONNECT_DELAY} segundos...")
                    await asyncio.sleep(RECONNECT_DELAY)

    async def send_ping_loop(self):
        """Envía pings periódicos al servidor."""
        try:
            while True:
                await asyncio.sleep(PING_INTERVAL)
                if self.websocket:
                    ping_message = {
                        "action": "ping",
                        "timestamp": datetime.now().isoformat()
                    }
                    await self.websocket.send(json.dumps(ping_message))
                    logger.debug("Ping enviado al servidor")
        except asyncio.CancelledError:
            pass
        except Exception as e:
            logger.error(f"Error en ping loop: {e}")

    def print_stats(self):
        """Imprime estadísticas del cliente."""
        logger.info("=" * 60)
        logger.info("ESTADÍSTICAS DEL CLIENTE")
        logger.info("=" * 60)
        logger.info(f"Eventos recibidos: {self.stats['events_received']}")
        logger.info(f"etl_analysis ejecutados: {self.stats['analysis_executed']}")
        logger.info(f"etl_upsert ejecutados: {self.stats['upsert_executed']}")
        logger.info(f"Ambos ejecutados: {self.stats['both_executed']}")
        logger.info(f"Errores: {self.stats['errors']}")
        logger.info(f"Última ejecución: {self.stats['last_execution'] or 'Nunca'}")
        logger.info("=" * 60)

    def start(self):
        """Inicia el cliente."""
        self.running = True
        logger.info("=" * 60)
        logger.info("INICIANDO CLIENTE WEBSOCKET ETL")
        logger.info("=" * 60)
        logger.info(f"Servidor: {self.server_url}")
        logger.info(f"Modo de ejecución: {self.execution_mode}")
        logger.info(f"Directorio etl_analysis: {self.etl_analysis_dir}")
        logger.info(f"Comando analysis: {self.etl_analysis_cmd}")
        logger.info(f"Directorio etl_upsert: {self.etl_upsert_dir}")
        logger.info(f"Comando upsert: {self.etl_upsert_cmd}")
        batch_delay = int(os.getenv("BATCH_DELAY", "5"))
        logger.info(f"Agrupación: {batch_delay} segundos")
        logger.info(f"Extensiones a procesar: {', '.join(PROCESS_EXTENSIONS)}")
        logger.info("=" * 60)
        
        # Verificar que los directorios existen
        if not self.etl_analysis_dir.exists():
            logger.error(f"❌ El directorio etl_analysis no existe: {self.etl_analysis_dir}")
            sys.exit(1)
        
        if not self.etl_upsert_dir.exists():
            logger.error(f"❌ El directorio etl_upsert no existe: {self.etl_upsert_dir}")
            sys.exit(1)
        
        # Verificar que los archivos de comandos existen
        analysis_cmd_file = self.etl_analysis_dir / self.etl_analysis_cmd.split()[1] if len(self.etl_analysis_cmd.split()) > 1 else None
        if analysis_cmd_file and not analysis_cmd_file.exists():
            logger.warning(f"⚠️ El archivo de analysis no existe: {analysis_cmd_file}")
        
        upsert_cmd_file = self.etl_upsert_dir / self.etl_upsert_cmd.split()[1] if len(self.etl_upsert_cmd.split()) > 1 else None
        if upsert_cmd_file and not upsert_cmd_file.exists():
            logger.warning(f"⚠️ El archivo de upsert no existe: {upsert_cmd_file}")
        
        asyncio.run(self.connect())

    def stop(self):
        """Detiene el cliente."""
        self.running = False
        logger.info("🛑 Deteniendo cliente WebSocket...")
        
        # Si hay cambios pendientes, ejecutarlos antes de detener
        if self.pending_changes and self.batch_timer_running:
            logger.info(f"Ejecutando procesos ETL finales para {len(self.pending_changes)} archivo(s) pendiente(s)...")
            asyncio.create_task(self.execute_etl_processes(self.pending_changes.copy()))
            self.pending_changes.clear()
        
        if self.batch_task and not self.batch_task.done():
            self.batch_task.cancel()
        self.print_stats()

# ═══════════════════════════════════════════════════════════════
# FUNCIÓN PRINCIPAL
# ═══════════════════════════════════════════════════════════════

def main():
    """Función principal."""
    import argparse
    
    parser = argparse.ArgumentParser(
        description='Cliente WebSocket para ejecutar etl_analysis y/o etl_upsert cuando se detectan cambios',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Ejemplos:
  # Usar configuración por defecto (modo smart)
  python3 cliente_websocket_etl.py
  
  # Especificar URL del servidor
  python3 cliente_websocket_etl.py --url ws://192.168.1.100:8765
  
  # Modo smart (detecta automáticamente qué ejecutar)
  python3 cliente_websocket_etl.py --mode smart
  
  # Solo ejecutar etl_analysis
  python3 cliente_websocket_etl.py --mode analysis
  
  # Solo ejecutar etl_upsert
  python3 cliente_websocket_etl.py --mode upsert
  
  # Ejecutar ambos siempre
  python3 cliente_websocket_etl.py --mode both
        """
    )
    
    parser.add_argument(
        '--url',
        default=WS_SERVER_URL,
        help=f'URL del servidor WebSocket (default: {WS_SERVER_URL})'
    )
    
    parser.add_argument(
        '--etl-analysis-dir',
        default=ETL_ANALYSIS_DIR,
        help=f'Directorio del proyecto etl_analysis (default: {ETL_ANALYSIS_DIR})'
    )
    
    parser.add_argument(
        '--etl-upsert-dir',
        default=ETL_UPSERT_DIR,
        help=f'Directorio del proyecto etl_upsert (default: {ETL_UPSERT_DIR})'
    )
    
    parser.add_argument(
        '--etl-analysis-cmd',
        default=ETL_ANALYSIS_CMD,
        help=f'Comando para ejecutar etl_analysis (default: {ETL_ANALYSIS_CMD})'
    )
    
    parser.add_argument(
        '--etl-upsert-cmd',
        default=ETL_UPSERT_CMD,
        help=f'Comando para ejecutar etl_upsert (default: {ETL_UPSERT_CMD})'
    )
    
    parser.add_argument(
        '--mode',
        choices=['smart', 'analysis', 'upsert', 'both'],
        default=EXECUTION_MODE,
        help=f'Modo de ejecución (default: {EXECUTION_MODE})'
    )
    
    parser.add_argument(
        '--batch-delay',
        type=int,
        default=int(os.getenv("BATCH_DELAY", "5")),
        help='Tiempo de agrupación en segundos - acumula cambios durante este tiempo (default: 5)'
    )
    
    parser.add_argument(
        '--log-level',
        choices=['DEBUG', 'INFO', 'WARNING', 'ERROR'],
        default=LOG_LEVEL,
        help=f'Nivel de logging (default: {LOG_LEVEL})'
    )
    
    args = parser.parse_args()
    
    # Actualizar variable de entorno si se especificó
    if args.batch_delay != int(os.getenv("BATCH_DELAY", "5")):
        os.environ["BATCH_DELAY"] = str(args.batch_delay)
    
    logging.getLogger().setLevel(getattr(logging, args.log_level))
    
    client = ETLWebSocketClient(
        args.url,
        args.etl_upsert_dir,
        args.etl_analysis_dir,
        args.etl_upsert_cmd,
        args.etl_analysis_cmd,
        args.mode
    )
    
    try:
        client.start()
    except KeyboardInterrupt:
        logger.info("\n⚠️ Interrupción recibida, deteniendo...")
        client.stop()
    except Exception as e:
        logger.error(f"❌ Error fatal: {e}", exc_info=True)
        sys.exit(1)

if __name__ == "__main__":
    main()
