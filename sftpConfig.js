/********************************************************************
 * sftpConfig.js ― pool de conexiones (máx. 10 por defecto)
 * ---------------------------------------------------------------
 * ▸ Mantiene **hasta N** sesiones SFTP reutilizables en paralelo
 *   (N = MAX_SFTP_CONNECTIONS, inicialmente 10).
 * ▸ Cada conexión sigue serializando sus propias operaciones
 *   mediante una cola FIFO interna, asegurando la integridad del
 *   canal SSH.  Las colas de distintas conexiones corren en
 *   paralelo, multiplicando el throughput de I/O.
 * ▸ Selección round-robin: se crean nuevas conexiones hasta
 *   alcanzar el límite, y luego se reparten las llamadas.
 * ▸ Incluye logs de bajo nivel (error, close, end) para depuración.
 ********************************************************************/

const path        = require('path').posix;
const SftpClient  = require('ssh2-sftp-client');
const { format }  = require('util');

/* ══════════════ 0. Concurrencia máxima ══════════════ */
const MAX_SFTP_CONNECTIONS = 10;          // ← ajusta aquí el pool

/* ═════════════ 1. Rutas base ═════════════ */
const CAN_BASE_DIR = '/home/fits/lek-files-dev/can';
const CAS_BASE_DIR = '/home/fits/lek-files-dev/cas';

const CAN_BOM_DIR  = path.join(CAN_BASE_DIR, 'bom');
const CAS_BOM_DIR  = path.join(CAS_BASE_DIR, 'bom');

const CAN_REPO_DIR = path.join(CAN_BASE_DIR, 'repo');
const CAS_REPO_DIR = path.join(CAS_BASE_DIR, 'repo');

const SAP_EXCEL_FOLDER = 'sap-files/excel';
const SAP_META_FOLDER  = 'sap-files/meta';

/* ═════════════ 2. Credenciales SFTP ═════════════ */
const sftpConfig = {
  host        : process.env.SFTP_HOST || '10.4.0.2',
  port        : Number(process.env.SFTP_PORT) || 22,
  username    : process.env.SFTP_USER || 'fits',
  password    : process.env.SFTP_PASS || 'CHANGE_ME',
  hostVerifier: () => true            // ⚠️  omite verificación de host-key
};

/* ═════════════ 3. Pool de conexiones ═════════════ */
class PooledSftp {
  constructor () {
    /** @type {{client:SftpClient, gate:Promise, connected:boolean, connecting:Promise|null}[]} */
    this._pool  = [];
    this._next  = 0;                       // índice round-robin
  }

  /* ─── crea un nuevo cliente y lo conecta ——— */
  async _createClient () {
    const client = new SftpClient();
    const cObj   = {
      client,
      gate      : Promise.resolve(),
      connected : false,
      connecting: null
    };
    this._attachLowLevelLogs(client);
    await this._ensureConnected(cObj);
    this._pool.push(cObj);
    return cObj;
  }

  /* ─── logs bajos a consola ─── */
  _attachLowLevelLogs (client) {
    const ts = () => new Date().toISOString();
    client.on('error', e   => console.error(`[${ts()}][SFTP] ERROR ${format(e)}`));
    client.on('close', he  => console.error(`[${ts()}][SFTP] CLOSE hadErr=${he}`));
    client.on('end',       () => console.error(`[${ts()}][SFTP] END (server closed channel)`));
  }

  /* ─── garante conexión viva en el cObj ─── */
  async _ensureConnected (cObj) {
    if (cObj.connected) return;
    if (!cObj.connecting) {
      cObj.connecting = cObj.client.connect(sftpConfig)
        .then(() => { cObj.connected = true; })
        .catch(err => { cObj.connecting = null; throw err; });
    }
    await cObj.connecting;
  }

  /* ─── elige un cObj disponible (round-robin / crea) ─── */
  async _pickClient () {
    if (this._pool.length < MAX_SFTP_CONNECTIONS) {
      return this._createClient();
    }
    const cObj = this._pool[this._next % this._pool.length];
    this._next++;
    await this._ensureConnected(cObj);
    return cObj;
  }

  /* ─── encola la operación en la cola privada del cObj ─── */
  async _enqueue (method, args) {
    const cObj = await this._pickClient();

    const run = () => {
      const member = cObj.client[method];
      // si no es función, simplemente devolvemos el valor
      if (typeof member !== 'function') return member;
      return member.apply(cObj.client, args);
    };

    const result = cObj.gate.then(run);
    cObj.gate = result.catch(() => {});   // mantiene la cola viva
    return result;
  }

  /* ─── Proxy público: métodos → _enqueue ─── */
  _buildProxy () {
    if (this._proxy) return this._proxy;

    this._proxy = new Proxy({}, {
      get: (_t, prop) => {
        // cuando todavía no hay clientes usa un stub vacío
        const sample = this._pool[0]?.client;

        /* ── propiedad no-función  →  exponer valor directamente ── */
        if (sample && typeof sample[prop] !== 'function') {
          return sample[prop];
        }

        /* ── métodos  →  wrapper que encola la llamada ── */
        return (...args) => this._enqueue(prop, args);
      }
    });
    return this._proxy;
  }


  /* ─── API externa ─── */
  async get () {
    await this._pickClient();      // asegura al menos uno
    return this._buildProxy();
  }

  async end () {
    for (const cObj of this._pool) {
      await cObj.gate.catch(() => {});
      if (cObj.connected) await cObj.client.end().catch(() => {});
    }
    this._pool  = [];
    this._proxy = null;
  }
}

const sftpSingleton = new PooledSftp();

/* ═════════════ 4. Exports ═════════════ */
module.exports = {
  /* Rutas base */
  CAN_BASE_DIR, CAS_BASE_DIR,
  CAN_BOM_DIR,  CAS_BOM_DIR,
  CAN_REPO_DIR, CAS_REPO_DIR,
  SAP_EXCEL_FOLDER, SAP_META_FOLDER,

  /* SFTP */
  MAX_SFTP_CONNECTIONS,
  sftpConfig,
  sftpSingleton
};