-- Script SQL para borrar la tabla CJI3$1GDhRNX9
-- Base de datos: LEK-RAW

USE `LEK-RAW`;

-- Verificar que la tabla existe antes de borrarla
SELECT 
    TABLE_NAME,
    TABLE_ROWS,
    CREATE_TIME,
    UPDATE_TIME
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = 'LEK-RAW'
  AND TABLE_NAME = 'CJI3$1GDhRNX9';

-- Borrar la tabla
DROP TABLE IF EXISTS `CJI3$1GDhRNX9`;

-- Verificar que fue borrada
SELECT 
    CASE 
        WHEN COUNT(*) = 0 THEN 'Tabla borrada exitosamente'
        ELSE 'Error: La tabla aún existe'
    END AS resultado
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = 'LEK-RAW'
  AND TABLE_NAME = 'CJI3$1GDhRNX9';
