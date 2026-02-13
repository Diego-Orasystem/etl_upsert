#!/bin/bash
# Script para borrar la tabla CJI3$1GDhRNX9 de LEK-RAW

DB_HOST="10.4.0.190"
DB_PORT="3306"
DB_USER="fits"
DB_PASS="fits.2024"
DB_NAME="LEK-RAW"
TABLE_NAME="CJI3\$1GDhRNX9"

echo "=========================================="
echo "Borrar tabla: ${TABLE_NAME}"
echo "Base de datos: ${DB_NAME}"
echo "=========================================="
echo ""

# Confirmación
read -p "¿Estás seguro de que deseas borrar la tabla ${TABLE_NAME}? (s/N): " confirm
if [[ ! $confirm =~ ^[Ss]$ ]]; then
    echo "Operación cancelada."
    exit 0
fi

echo ""
echo "Borrando tabla..."

# Ejecutar comando MySQL
mysql -h "${DB_HOST}" -P "${DB_PORT}" -u "${DB_USER}" -p"${DB_PASS}" "${DB_NAME}" <<EOF
DROP TABLE IF EXISTS \`${TABLE_NAME}\`;
SELECT 'Tabla ${TABLE_NAME} borrada exitosamente' AS resultado;
EOF

if [ $? -eq 0 ]; then
    echo ""
    echo "✅ Tabla ${TABLE_NAME} borrada exitosamente"
    echo ""
    echo "Nota: Si los archivos .meta y .knfo existen, la tabla se recreará"
    echo "      automáticamente la próxima vez que etl_upsert procese esos archivos."
else
    echo ""
    echo "❌ Error al borrar la tabla"
    exit 1
fi


