const mysql = require('mysql2/promise');

// configuración por entorno
const {
  DB_HOST = '10.4.0.190',
  DB_PORT = '3306',
  DB_USER = 'fits',
  DB_PASS = 'fits.2024',
  DB_RAW_NAME = 'LEK-RAW',
  DB_JOINED_NAME = 'LEK-JOINED',
  DB_CTRL_NAME = 'LEK-CTRL',
  DB_MMIM_FACT = 'LEK-MMIM-FACT',
  DB_POOL_LIMIT = '6'
} = process.env;

const RETRY_MIN = 300;       // ms
const RETRY_MAX = 10000;     // ms
const PING_INTERVAL = 50000; // ms

const BASE_CFG = {
  host: DB_HOST,
  port: Number(DB_PORT),
  user: DB_USER,
  password: DB_PASS,
  connectTimeout: 60000,
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: Number(DB_POOL_LIMIT),
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
};

// DB_PARALLEL exporta paralelismo
const DB_PARALLEL = Number(DB_POOL_LIMIT);

// pools perezosos
const POOLS = {};
const POOL_CONFIGS = {
  raw: DB_RAW_NAME,
  joined: DB_JOINED_NAME,
  ctrl: DB_CTRL_NAME,
  mmim_fact: DB_MMIM_FACT,
};

async function _ensurePool(key) {
  if (POOLS[key]) return POOLS[key];
  const cfg = { ...BASE_CFG, database: POOL_CONFIGS[key] || DB_RAW_NAME };
  POOLS[key] = mysql.createPool(cfg);
  return POOLS[key];
}

// obtén conexión con backoff y keep-alive
async function getConnection(dbKey = 'raw') {
  const key = POOL_CONFIGS[dbKey] ? dbKey : 'raw';
  const pool = await _ensurePool(key);
  let delay = RETRY_MIN;

  while (true) {
    try {
      const conn = await pool.getConnection();
      // ping inicial
      await conn.ping();
      // keep-alive
      const pingTimer = setInterval(async () => {
        try { await conn.ping(); } catch (_) {}
      }, PING_INTERVAL);
      // wrap release to clear timer
      const realRelease = conn.release.bind(conn);
      conn.release = () => {
        clearInterval(pingTimer);
        realRelease();
      };
      return conn;
    } catch (err) {
      console.warn(
        `[dbMariaService] (${key}) conexión fallida: ${err.code || err.message}. ` +
        `reintentando en ${delay}ms`
      );
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(delay * 2, RETRY_MAX);
    }
  }
}

const getRawConnection = () => getConnection('raw');
const getJoinedConnection = () => getConnection('joined');
const getCtrlConnection = () => getConnection('ctrl');
const getMmimFactConnection = () => getConnection('mmim_fact');

module.exports = {
  DB_PARALLEL,
  DB_RAW_NAME,
  DB_JOINED_NAME,
  DB_CTRL_NAME,
  DB_MMIM_FACT,
  getConnection,
  getRawConnection,
  getJoinedConnection,
  getCtrlConnection,
  getMmimFactConnection,
};
