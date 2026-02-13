# 📦 Cambios: Agrupación de Eventos WebSocket

## ✅ Implementado: Agrupación de Cambios

Se modificó el cliente WebSocket para **agrupar todos los cambios durante 5 segundos** y ejecutar el análisis **una sola vez** al final, en lugar de ejecutarlo por cada cambio individual.

---

## 🎯 Problema Resuelto

**Antes:**
- Si se modifican 100 archivos → se reciben 100 notificaciones
- Se ejecuta el proceso ETL 100 veces
- Carga innecesaria del sistema
- Posibles problemas de concurrencia

**Ahora:**
- Si se modifican 100 archivos en 5 segundos → se agrupan todos
- Se ejecuta el proceso ETL **1 sola vez** con todos los cambios
- Menor carga del sistema
- Evita problemas de concurrencia

---

## 🔄 Cómo Funciona

### Flujo de Agrupación:

```
1. Llega evento de cambio → Se agrega a la lista de pendientes
2. Si no hay timer corriendo → Inicia timer de 5 segundos
3. Si llegan más eventos → Se agregan a la lista (NO reinicia el timer)
4. Después de 5 segundos → Ejecuta análisis UNA VEZ con todos los archivos
5. Limpia la lista y espera nuevos cambios
```

### Ejemplo:

```
Tiempo 0s:  Archivo1.xlsx modificado → Inicia timer (5s)
Tiempo 1s:  Archivo2.xlsx modificado → Agregado a lista
Tiempo 2s:  Archivo3.xlsx modificado → Agregado a lista
Tiempo 3s:  Archivo4.xlsx modificado → Agregado a lista
...
Tiempo 5s:  ⚡ Ejecuta análisis UNA VEZ para los 4 archivos
```

---

## ⚙️ Configuración

### Variable de Entorno:
```bash
export BATCH_DELAY=5  # Segundos de agrupación (default: 5)
```

### En el Servicio:
```ini
Environment="BATCH_DELAY=5"
```

### Como Argumento:
```bash
python3 cliente_websocket_etl.py --batch-delay 5
```

---

## 📊 Ventajas

✅ **Eficiencia**: Ejecuta el proceso una sola vez en lugar de múltiples veces
✅ **Rendimiento**: Reduce la carga del sistema significativamente
✅ **Confiabilidad**: Evita problemas de concurrencia y ciclos infinitos
✅ **Flexibilidad**: Configurable según necesidades (default: 5 segundos)

---

## 🔍 Logs

Cuando se agrupan cambios, verás en los logs:

```
📦 Iniciando agrupación de cambios (esperando 5s para más cambios)
📦 Archivo agregado al lote actual (2 archivo(s) en espera)
📦 Archivo agregado al lote actual (3 archivo(s) en espera)
📦 Ejecutando análisis agrupado para 3 archivo(s) cambiado(s)
Ejecutando análisis ETL para 3 archivo(s) cambiado(s)
Análisis ETL ejecutado exitosamente
```

---

## 🔄 Migración desde DEBOUNCE_DELAY

Si tenías configurado `DEBOUNCE_DELAY`, ahora usa `BATCH_DELAY`:

**Antes:**
```bash
export DEBOUNCE_DELAY=2
```

**Ahora:**
```bash
export BATCH_DELAY=5
```

---

## 📝 Notas Importantes

1. **El timer NO se reinicia** cuando llegan nuevos eventos durante los 5 segundos
2. **Todos los cambios se agrupan** y se procesan juntos al final
3. **Si no hay más cambios** durante 5 segundos, se ejecuta automáticamente
4. **Al detener el servicio**, ejecuta cualquier cambio pendiente antes de cerrar

---

## ✅ Archivos Modificados

- ✅ `cliente_websocket_etl.py` - Lógica de agrupación implementada
- ✅ `websocket-etl-client.service` - Variable de entorno actualizada
- ✅ `instalar_ahora.sh` - Script de instalación actualizado

---

## 🚀 Para Aplicar los Cambios

Si el servicio ya está corriendo:

```bash
# Reiniciar el servicio para cargar los cambios
sudo systemctl restart websocket-etl-client.service

# Ver logs para verificar que funciona
sudo journalctl -u websocket-etl-client -f
```

Si el servicio no está corriendo:

```bash
# Iniciar el servicio
sudo systemctl start websocket-etl-client.service
```

---

## 🎉 Resultado

Ahora el sistema es mucho más eficiente:
- ✅ Agrupa cambios automáticamente
- ✅ Ejecuta el análisis una sola vez
- ✅ Evita ciclos y problemas de concurrencia
- ✅ Mejor rendimiento general


