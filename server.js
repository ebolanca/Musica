
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { fetchTrackMetadataFromWikiAndMB } = require('./scripts/metadata_wiki_provider');

// Detección de entorno
const IS_RUNNING_ON_OMEN = fs.existsSync("D:\\media-library") || __dirname.toLowerCase().startsWith('d:\\') || fs.existsSync("/mnt/d/media-library") || __dirname.startsWith('/mnt/d');

// Rutas de datos centralizadas
const DATA_DIR = process.env.MUSICA_DATA_DIR ? path.resolve(process.env.MUSICA_DATA_DIR) : path.join(__dirname, 'data');
const LYRICS_DB_PATH = path.join(DATA_DIR, 'lyrics_db.json');
const TITLE_OVERRIDES_PATH = path.join(DATA_DIR, 'title_overrides.json');
const METADATA_CACHE_FILE = path.join(DATA_DIR, 'metadata_cache.json');
const ANALYSES_DB_PATH = path.join(DATA_DIR, 'analyses_db.json');
const PLAYBACK_HISTORY_FILE = path.join(DATA_DIR, 'playback_history.json');
const DAILY_LOG_FILE = path.join(DATA_DIR, 'daily_listening_log.json');
const MANUAL_TRACKS_FILE = path.join(DATA_DIR, 'manual_tracks.json');
const OMEN_MANUAL_TRACKS_FILE = IS_RUNNING_ON_OMEN ? MANUAL_TRACKS_FILE : '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\manual_tracks.json';

// Utilidades robustas de I/O y sanitización de BOM UTF-8
function stripBom(str) {
    if (typeof str !== 'string') return str;
    return str.charCodeAt(0) === 0xFEFF ? str.slice(1) : str;
}

function safeJsonParse(raw, fallback = {}) {
    if (!raw) return fallback;
    try {
        return JSON.parse(stripBom(raw));
    } catch(e) {
        return fallback;
    }
}

function safeAtomicWriteSync(filePath, dataStr) {
    const tmpPath = `${filePath}.tmp${process.pid}_${Date.now()}`;
    try {
        fs.writeFileSync(tmpPath, dataStr, 'utf8');
        try {
            fs.renameSync(tmpPath, filePath);
        } catch (renameErr) {
            fs.copyFileSync(tmpPath, filePath);
            try { fs.unlinkSync(tmpPath); } catch(e){}
        }
    } catch (err) {
        console.error(`Error en safeAtomicWriteSync para ${filePath}:`, err.message);
    }
}

let lyricsSaveDebounceTimer = null;
function saveLyricsDbDebounced() {
    if (lyricsSaveDebounceTimer) clearTimeout(lyricsSaveDebounceTimer);
    lyricsSaveDebounceTimer = setTimeout(() => {
        try {
            const dataStr = JSON.stringify(cachedLyricsDb);
            safeAtomicWriteSync(LYRICS_DB_PATH, dataStr);
            console.log('💾 [LYRICS DB] Base de datos guardada en disco en local.');

            // Replicar en caliente a OMEN si no estamos ya ejecutando en OMEN
            if (!IS_RUNNING_ON_OMEN) {
                const REMOTE_LYRICS_DB = "\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\lyrics_db.json";
                if (fs.existsSync(path.dirname(REMOTE_LYRICS_DB))) {
                    fs.writeFile(REMOTE_LYRICS_DB, dataStr, 'utf8', (errRemote) => {
                        if (errRemote) console.error('Error replicando LYRICS_DB a OMEN:', errRemote.message);
                        else console.log('🌐 [LYRICS DB] Sincronizado en tiempo real con OMEN.');
                    });
                }
            }
        } catch(e) {
            console.error('Error en saveLyricsDbDebounced:', e.message);
        }
    }, 300);
}

function normalizePlaylistKey(name) {
    if (!name) return 'Música viejuna';
    const clean = name.trim();
    if (/viejuna/i.test(clean)) return 'Música viejuna';
    if (/siglo\s*xxi/i.test(clean)) return 'Siglo XXI';
    if (/española|espanola/i.test(clean)) return 'Española';
    if (/latina/i.test(clean)) return 'Música latina';
    if (/dance/i.test(clean)) return 'Dance';
    return clean;
}

function isBenignTimeoutArtifact(err) {
    return err && (err.name === 'TimeoutError' || err.name === 'AbortError') &&
        /aborted due to timeout/i.test(err.message || '');
}

// Handlers globales tolerantes a fallos (no tumban el proceso para mantener alta disponibilidad 24/7)
process.on('unhandledRejection', (reason) => {
    if (isBenignTimeoutArtifact(reason)) return;
    console.warn('⚠️ [UNHANDLED REJECTION] (Capturado sin reiniciar servidor):', reason && (reason.stack || reason.message || reason));
});
process.on('uncaughtException', (err) => {
    if (isBenignTimeoutArtifact(err)) return;
    console.error('⚠️ [UNCAUGHT EXCEPTION] (Capturado sin reiniciar servidor):', err && (err.stack || err.message || err));
});

// Cargar variables de entorno desde ~/.secrets/musica.env (OMEN) o .env local (MSI)
const ENV_CANDIDATES = [
    '/home/roberto/.secrets/musica.env',
    path.join(__dirname, '.env')
];
for (const envPath of ENV_CANDIDATES) {
    if (fs.existsSync(envPath)) {
        try {
            const envLines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
            for (const l of envLines) {
                const trimmed = l.trim();
                if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
                    const eqIdx = trimmed.indexOf('=');
                    const k = trimmed.slice(0, eqIdx).trim();
                    let v = trimmed.slice(eqIdx + 1).trim();
                    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
                        v = v.slice(1, -1);
                    }
                    if (k && process.env[k] === undefined) {
                        process.env[k] = v;
                    }
                }
            }
        } catch(e){}
    }
}

// ==========================================================================
// 🔐 Autenticación (contraseña única compartida, sesión de ~30 días)
// ==========================================================================
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const REMOTE_API_TOKEN = process.env.REMOTE_API_TOKEN || '';
const MSI_DASHBOARD_URL = (process.env.MSI_DASHBOARD_URL || 'http://100.115.131.127:4000').replace(/\/+$/, '');
const MSI_DISPLAY_API_KEY = process.env.MSI_DISPLAY_API_KEY || '';
const DOCKER_API_KEY = process.env.DOCKER_API_KEY || '';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const SESSION_COOKIE_NAME = 'musica_session';

function isValidRemoteToken(req) {
    if (!REMOTE_API_TOKEN) return false;
    const provided = String(req.headers['x-remote-token'] || '');
    if (!provided) return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(REMOTE_API_TOKEN, 'utf8');
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(a, b);
    } catch (e) {
        return false;
    }
}

if (!APP_PASSWORD || !SESSION_SECRET) {
    console.warn('⚠️ [AUTH] APP_PASSWORD/SESSION_SECRET no configurados en .env: la app queda SIN protección de login.');
}

function signSession(expiresAt) {
    const hmac = crypto.createHmac('sha256', SESSION_SECRET).update(String(expiresAt)).digest('hex');
    return `${expiresAt}.${hmac}`;
}

function verifySession(cookieValue) {
    if (!cookieValue || !SESSION_SECRET) return false;
    const [expiresAtStr, hmac] = cookieValue.split('.');
    const expiresAt = parseInt(expiresAtStr, 10);
    if (!expiresAt || !hmac || Date.now() > expiresAt) return false;
    const expected = crypto.createHmac('sha256', SESSION_SECRET).update(String(expiresAt)).digest('hex');
    try {
        return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(expected));
    } catch(e) {
        return false; // longitud distinta -> timingSafeEqual lanza en vez de devolver false
    }
}

function parseCookies(req) {
    const header = req.headers.cookie;
    const out = {};
    if (!header) return out;
    header.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx === -1) return;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    });
    return out;
}

// Acceso público (musicamix.staygandia.es / musicamix.majecruz.es) = funciones reducidas
// y autenticación obligatoria. Entrando por la red Tailscale/localhost se conserva siempre
// la app completa y acceso directo de confianza sin requerir contraseña.
const PUBLIC_HOSTNAMES = ['musicamix.staygandia.es', 'musicamix.majecruz.es'];
function isMobileClient(req) {
    const ua = (req.headers['user-agent'] || '').toLowerCase();
    return /android|iphone|ipad|ipod|mobile|blackberry|iemobile|opera mini/i.test(ua);
}
function isPublicHost(req) {
    const h = (req.hostname || '').toLowerCase();
    return PUBLIC_HOSTNAMES.includes(h);
}

function isAuthenticated(req) {
    if (!APP_PASSWORD || !SESSION_SECRET) return true; // sin configurar -> no bloquear (uso local sin login)
    // Red privada Tailscale / local / IP directa: acceso transparente directo sin bloqueo de sesión
    if (!isPublicHost(req)) return true;
    const cookies = parseCookies(req);
    return verifySession(cookies[SESSION_COOKIE_NAME]);
}
function blockInPublicMode(req, res, next) {
    // En PC / escritorio se habilitan todas las funciones; solo se limitan en móviles para ahorrar datos
    if (isPublicHost(req) && isMobileClient(req)) {
        return res.status(403).json({ error: 'Esta función no está disponible en la versión móvil' });
    }
    next();
}

// Limitador de intentos de login: máx. 5 fallos por IP en 15 minutos.
const loginAttempts = new Map(); // ip -> { count, firstAttemptAt }
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function isLoginRateLimited(ip) {
    const entry = loginAttempts.get(ip);
    if (!entry) return false;
    if (Date.now() - entry.firstAttemptAt > LOGIN_WINDOW_MS) {
        loginAttempts.delete(ip);
        return false;
    }
    return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function registerLoginFailure(ip) {
    const entry = loginAttempts.get(ip);
    if (!entry || Date.now() - entry.firstAttemptAt > LOGIN_WINDOW_MS) {
        loginAttempts.set(ip, { count: 1, firstAttemptAt: Date.now() });
    } else {
        entry.count++;
    }
}

// Tokens firmados de un solo archivo para /media-music y /media-videos: un Chromecast (u
// otro dispositivo de "Transmitir") hace su propia petición HTTP directa al servidor y no
// tiene la cookie de sesión del navegador, así que sin esto el archivo le devolvía 401. El
// token solo autoriza esa ruta exacta durante un tiempo limitado, no toda la biblioteca.
const MEDIA_TOKEN_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 horas

function signMediaToken(relPath, expiresAt) {
    return crypto.createHmac('sha256', SESSION_SECRET).update(`${relPath}|${expiresAt}`).digest('hex');
}

function isValidMediaTokenRequest(req) {
    if (!SESSION_SECRET) return false;
    // req.path llega tal cual (con %20 etc. sin decodificar); /api/media-token firma la
    // ruta ya decodificada (así llega req.query.path), así que hay que decodificar aquí
    // también para que ambos lados firmen exactamente la misma cadena.
    let reqPath;
    try { reqPath = decodeURIComponent(req.path); } catch(e) { return false; }
    if (!(reqPath.startsWith('/media-music/') || reqPath.startsWith('/media-videos/'))) return false;
    const { mtoken, exp } = req.query;
    if (!mtoken || !exp) return false;
    const expiresAt = parseInt(exp, 10);
    if (!expiresAt || Date.now() > expiresAt) return false;
    const expected = signMediaToken(reqPath, expiresAt);
    try {
        return mtoken.length === expected.length && crypto.timingSafeEqual(Buffer.from(mtoken), Buffer.from(expected));
    } catch(e) {
        return false;
    }
}

let titleOverrides = {};
function loadTitleOverrides() {
    if (fs.existsSync(TITLE_OVERRIDES_PATH)) {
        try { 
            titleOverrides = safeJsonParse(fs.readFileSync(TITLE_OVERRIDES_PATH, 'utf8'), {}); 
        } catch(e) {}
    }
}
loadTitleOverrides();

function titleOverrideKey(artist, title) {
    const normA = String(artist || '').toLowerCase().replace(/[,&]/g, ' ').replace(/\s+/g, ' ').trim();
    const normT = cleanTrackTitle(String(title || '')).toLowerCase().trim();
    return `${normA} - ${normT}`;
}

function saveTitleOverrides() {
    try {
        const dataStr = JSON.stringify(titleOverrides, null, 2);
        safeAtomicWriteSync(TITLE_OVERRIDES_PATH, dataStr);
        if (!IS_RUNNING_ON_OMEN) {
            const REMOTE_TITLE_OVERRIDES = "\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\title_overrides.json";
            if (fs.existsSync(path.dirname(REMOTE_TITLE_OVERRIDES))) {
                fs.writeFile(REMOTE_TITLE_OVERRIDES, dataStr, 'utf8', () => {});
            }
        }
    } catch(e) {
        console.error('Error guardando title_overrides:', e.message);
    }
}

let metadataCache = {};
let fastNormMetaMap = new Map();
let fastTitleMetaMap = new Map();

function buildFastMetadataIndex() {
    fastNormMetaMap.clear();
    fastTitleMetaMap.clear();
    for (const [k, meta] of Object.entries(metadataCache)) {
        if (!meta || !meta.coverUrl) continue;
        const normK = k.toLowerCase().replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '');
        if (normK) fastNormMetaMap.set(normK, meta);
        if (meta.title) {
            const cleanT = cleanTrackTitle(meta.title).toLowerCase().replace(/[^a-z0-9]/g, '');
            if (cleanT && cleanT.length >= 4 && !fastTitleMetaMap.has(cleanT)) {
                fastTitleMetaMap.set(cleanT, meta);
            }
        }
    }
}

function loadMetadataCache() {
    if (fs.existsSync(METADATA_CACHE_FILE)) {
        try { 
            metadataCache = safeJsonParse(fs.readFileSync(METADATA_CACHE_FILE, 'utf8'), {}); 
        } catch(e){}
    }
    buildFastMetadataIndex();
}
loadMetadataCache();

let metaSaveTimer = null;
function saveMetadataCacheDebounced() {
    if (metaSaveTimer) clearTimeout(metaSaveTimer);
    metaSaveTimer = setTimeout(() => {
        try {
            const dataStr = JSON.stringify(metadataCache, null, 2);
            safeAtomicWriteSync(METADATA_CACHE_FILE, dataStr);
            if (!IS_RUNNING_ON_OMEN) {
                const REMOTE_METADATA_CACHE = "\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\metadata_cache.json";
                fs.writeFile(REMOTE_METADATA_CACHE, dataStr, 'utf8', () => {});
            }
        } catch(e) {
            console.error("Error en saveMetadataCacheDebounced:", e.message);
        }
    }, 1500);
}
function saveMetadataCache() {
    saveMetadataCacheDebounced();
}

let cachedAnalyses = {};
let fastAnalysesMap = new Map();

function buildFastAnalysesIndex() {
    fastAnalysesMap.clear();
    for (const [k, v] of Object.entries(cachedAnalyses)) {
        const normK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (normK) fastAnalysesMap.set(normK, v);
    }
}

function loadAnalysesDb() {
    if (fs.existsSync(ANALYSES_DB_PATH)) {
        try { 
            cachedAnalyses = safeJsonParse(fs.readFileSync(ANALYSES_DB_PATH, 'utf8'), {}); 
        } catch(e){}
    }
    buildFastAnalysesIndex();
}
loadAnalysesDb();

// scripts/worker_ai_analyses.js (proceso pm2 separado) escribe este mismo archivo en
// paralelo. Antes de guardar, se relee el disco y se fusiona con la copia en memoria
// (disco primero, memoria encima) para no perder entradas que el worker haya añadido
// desde el último load; y se escribe de forma atómica (safeAtomicWriteSync) para evitar tanto
// los EBUSY/EPERM por colisión de escritura como archivos truncados si el proceso muere a mitad.
function persistAnalysesDb() {
    try {
        let diskDb = {};
        if (fs.existsSync(ANALYSES_DB_PATH)) {
            try { diskDb = JSON.parse(fs.readFileSync(ANALYSES_DB_PATH, 'utf8')); } catch(e) {}
        }
        cachedAnalyses = { ...diskDb, ...cachedAnalyses };
        const dataStr = JSON.stringify(cachedAnalyses, null, 2);
        safeAtomicWriteSync(ANALYSES_DB_PATH, dataStr);
        if (!IS_RUNNING_ON_OMEN) {
            const REMOTE_ANALYSES_DB = "\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\analyses_db.json";
            fs.writeFile(REMOTE_ANALYSES_DB, dataStr, 'utf8', () => {});
        }
    } catch(e) {
        console.error("Error persistiendo analyses_db:", e.message);
    }
}

let analysesSaveTimer = null;
function saveAnalysesDbDebounced() {
    if (analysesSaveTimer) clearTimeout(analysesSaveTimer);
    analysesSaveTimer = setTimeout(persistAnalysesDb, 1500);
}
function saveAnalysesDb() {
    saveAnalysesDbDebounced();
}
let cachedLyricsDb = {};

function cleanTrackKey(str) {
    if (!str) return '';
    return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

// Sanea artist/title de entrada del usuario antes de usarlos para construir comandos de
// shell (exec) o rutas de archivo: quita separadores de ruta, colapsa ".." (path traversal)
// y elimina metacaracteres que cmd.exe interpreta incluso dentro de comillas (& | ^ < > % ").
// Emparejamiento difuso de archivo existente por artista/título normalizados. Exige una
// longitud mínima en ambas claves antes de usar includes(): con títulos/artistas muy cortos
// (p.ej. título "x"), un includes() sin este límite puede "coincidir" con archivos reales sin
// relación (cualquier nombre que contenga esa letra, como "Alex...") y sobrescribirlos.
const MIN_FUZZY_MATCH_LEN = 4;
function fuzzyTrackFileMatches(fNorm, wantedNorm, cleanTKey, artistKey) {
    if (fNorm === wantedNorm) return true;
    if (cleanTKey.length < MIN_FUZZY_MATCH_LEN || artistKey.length < MIN_FUZZY_MATCH_LEN) return false;
    return fNorm.includes(cleanTKey) && fNorm.includes(artistKey);
}

// Mismo problema (includes() bidireccional sin longitud mínima) en las búsquedas de letras/
// metadatos por clave normalizada "artista+título" combinada: usado para fusionar/reescribir
// datos de una canción existente, no para sobrescribir archivos, pero puede mezclar letras o
// carátulas de dos canciones distintas si alguna de las dos claves es demasiado corta.
function fuzzyNormKeyMatches(normA, normB) {
    if (normA === normB) return true;
    if (normA.length < MIN_FUZZY_MATCH_LEN || normB.length < MIN_FUZZY_MATCH_LEN) return false;
    return normA.includes(normB) || normB.includes(normA);
}

// child_process.exec() con `timeout` en Windows solo mata el proceso cmd.exe al expirar,
// no a los procesos hijos que este haya lanzado (yt-dlp.exe, y a su vez ffmpeg.exe), que
// quedan huérfanos corriendo indefinidamente. `taskkill /T` sí mata el árbol completo
// usando el ParentProcessId original, aunque cmd.exe ya haya terminado.
function execWithTreeKill(cmd, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    const { exec } = require('child_process');
    const safeOptions = Object.assign({
        windowsHide: true,
        maxBuffer: 20 * 1024 * 1024
    }, options || {});
    safeOptions.windowsHide = true; // Forzar SIEMPRE ocultación de ventana de consola en Windows
    const child = exec(cmd, safeOptions, callback);
    const timeoutMs = safeOptions.timeout;
    if (timeoutMs && child.pid) {
        const pid = child.pid;
        const killer = setTimeout(() => {
            try {
                require('child_process').execSync(`taskkill /pid ${pid} /T /F`, {
                    windowsHide: true,
                    stdio: 'ignore'
                });
            } catch(e) {}
        }, timeoutMs + 500);
        child.once('exit', () => clearTimeout(killer));
    }
    return child;
}

function execFileWithTreeKill(bin, args, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    const { execFile } = require('child_process');
    const safeOptions = Object.assign({
        windowsHide: true,
        shell: false,
        maxBuffer: 20 * 1024 * 1024
    }, options || {});
    safeOptions.windowsHide = true;
    safeOptions.shell = false;
    const child = execFile(bin, args, safeOptions, callback);
    const timeoutMs = safeOptions.timeout;
    if (timeoutMs && child.pid) {
        const pid = child.pid;
        const killer = setTimeout(() => {
            try {
                if (process.platform === 'win32') {
                    require('child_process').execSync(`taskkill /pid ${pid} /T /F`, {
                        windowsHide: true,
                        stdio: 'ignore'
                    });
                } else {
                    process.kill(pid, 'SIGKILL');
                }
            } catch(e) {}
        }, timeoutMs + 500);
        child.once('exit', () => clearTimeout(killer));
    }
    return child;
}

function sanitizeArtistTitleInput(str) {
    if (!str) return '';
    return String(str)
        .replace(/[\\/]/g, '')
        .replace(/\.\.+/g, '.')
        .replace(/["&|^<>%;\r\n\t]/g, '')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim()
        .slice(0, 200);
}

let fastLyricsMap = new Map();

function buildFastLyricsIndex() {
    fastLyricsMap.clear();
    for (const [k, v] of Object.entries(cachedLyricsDb)) {
        const normK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (normK) fastLyricsMap.set(normK, v);
    }
}

function loadLyricsDb() {
    if (fs.existsSync(LYRICS_DB_PATH)) {
        try { cachedLyricsDb = JSON.parse(fs.readFileSync(LYRICS_DB_PATH, 'utf8')); } catch(e){}
    }
    buildFastLyricsIndex();
}
loadLyricsDb();

function findLyricsForTrack(artist, title) {
    const cleanT = cleanTrackTitle(title);
    const danceT = cleanDanceTrackTitle(cleanT);
    const primArtist = getArtistTokens(artist)[0] || artist;

    if (cachedLyricsDb[`${artist} - ${title}`]) return cachedLyricsDb[`${artist} - ${title}`];
    if (cachedLyricsDb[`${artist} - ${cleanT}`]) return cachedLyricsDb[`${artist} - ${cleanT}`];
    if (cachedLyricsDb[`${artist} - ${danceT}`]) return cachedLyricsDb[`${artist} - ${danceT}`];
    if (cachedLyricsDb[`${primArtist} - ${cleanT}`]) return cachedLyricsDb[`${primArtist} - ${cleanT}`];
    if (cachedLyricsDb[`${primArtist} - ${danceT}`]) return cachedLyricsDb[`${primArtist} - ${danceT}`];
    if (cachedLyricsDb[cleanT]) return cachedLyricsDb[cleanT];
    if (cachedLyricsDb[danceT]) return cachedLyricsDb[danceT];
    if (cachedLyricsDb[title]) return cachedLyricsDb[title];

    const normTarget = `${artist}${cleanT}`.toLowerCase().replace(/[^a-z0-9]/g, '');
    const normDanceTarget = `${primArtist}${danceT}`.toLowerCase().replace(/[^a-z0-9]/g, '');
    const fastMatch = fastLyricsMap.get(normTarget) || fastLyricsMap.get(normDanceTarget);
    if (fastMatch) return fastMatch;
    return null;
}

const LRCLIB_USER_AGENT = 'MusicaApp/2.3.1 (https://github.com/ebolanca/Musica; contact@majecruz.es)';

async function fetchLrclib(url, timeoutMs = 8000) {
    try {
        const res = await fetch(url, {
            headers: {
                'User-Agent': LRCLIB_USER_AGENT,
                'Accept': 'application/json'
            },
            signal: AbortSignal.timeout(timeoutMs)
        });
        return res;
    } catch (e) {
        return null;
    }
}

async function searchLrclibCascade(artist, title) {
    const cleanT = cleanTrackTitle(title);
    const danceCleanT = cleanDanceTrackTitle(cleanT);
    const artists = getArtistTokens(artist);
    const primArtist = artists[0] || artist;

    let bestPlain = null;
    let isInstrumental = false;

    // Fase 1: Coincidencias exactas con /api/get
    const getCandidates = [
        { a: artist, t: danceCleanT },
        { a: primArtist, t: danceCleanT }
    ];
    if (cleanT !== danceCleanT) {
        getCandidates.push({ a: artist, t: cleanT });
        getCandidates.push({ a: primArtist, t: cleanT });
    }
    if (artists.length > 1 && artists[1]) {
        getCandidates.push({ a: artists[1], t: danceCleanT });
    }

    for (const c of getCandidates) {
        try {
            const getUrl = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(c.a)}&track_name=${encodeURIComponent(c.t)}`;
            const res = await fetchLrclib(getUrl, 6000);
            if (res && res.ok) {
                const data = await res.json();
                if (data.syncedLyrics && data.syncedLyrics.trim().length > 10) {
                    return { syncedLyrics: data.syncedLyrics, data };
                }
                if (data.plainLyrics && !bestPlain) {
                    bestPlain = { plainLyrics: data.plainLyrics, data };
                }
                if (data.instrumental) isInstrumental = true;
            }
        } catch(e) {}
    }

    // Fase 2: Búsqueda flexible por queries con /api/search (priorizando syncedLyrics)
    const searchQueries = new Set();
    searchQueries.add(`${primArtist} ${danceCleanT}`);
    searchQueries.add(`${artist} ${danceCleanT}`);
    if (artists.length > 1 && artists[1]) {
        searchQueries.add(`${artists[1]} ${danceCleanT}`);
    }
    if (cleanT !== danceCleanT) {
        searchQueries.add(`${primArtist} ${cleanT}`);
        searchQueries.add(`${artist} ${cleanT}`);
    }
    if (danceCleanT.length >= 4) {
        searchQueries.add(danceCleanT);
    }

    const normArtistTokens = artists.map(a => cleanTrackKey(a)).filter(Boolean);
    const normDanceCleanT = cleanTrackKey(danceCleanT);

    for (const q of searchQueries) {
        try {
            const sUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
            const sres = await fetchLrclib(sUrl, 7000);
            if (sres && sres.ok) {
                const list = await sres.json();
                if (Array.isArray(list) && list.length > 0) {
                    for (const item of list) {
                        const itemNormArtist = cleanTrackKey(item.artistName);
                        const itemNormTitle = cleanTrackKey(item.trackName);

                        const matchesArtist = normArtistTokens.some(tok => itemNormArtist.includes(tok) || tok.includes(itemNormArtist));
                        const matchesTitle = itemNormTitle.includes(normDanceCleanT) || normDanceCleanT.includes(itemNormTitle);

                        if (matchesArtist || (matchesTitle && normArtistTokens.length === 0)) {
                            if (item.syncedLyrics && item.syncedLyrics.trim().length > 10) {
                                return { syncedLyrics: item.syncedLyrics, data: item };
                            }
                            if (item.plainLyrics && !bestPlain) {
                                bestPlain = { plainLyrics: item.plainLyrics, data: item };
                            }
                            if (item.instrumental) {
                                isInstrumental = true;
                            }
                        }
                    }
                }
            }
        } catch(e) {}
    }

    if (bestPlain) return bestPlain;
    if (isInstrumental) return { instrumental: true };
    return null;
}

const LYRICS_CACHE_FILE = path.join(__dirname, 'data', 'lyrics_cache.json');
let lyricsTransCache = {};
if (fs.existsSync(LYRICS_CACHE_FILE)) {
    try { lyricsTransCache = JSON.parse(fs.readFileSync(LYRICS_CACHE_FILE, 'utf8')); } catch(e){}
}

async function translateLyricsBatch(lines) {
    if (!lines || lines.length === 0) return lines;
    
    // Check if song is already in Spanish
    const fullSample = lines.slice(0, 15).map(l => l.text || '').join(' ').toLowerCase();
    const spanishWords = fullSample.match(/\b(que|para|estoy|corazón|noche|nada|amor|vida|todo|cuando|tiempo|quiero|tengo|hacer|siento|solo|esta|pero|como|por|mas|bien|ella|este|aqui|donde)\b/gi) || [];
    if (spanishWords.length >= 4) {
        return lines;
    }

    // 1. Primero: aplicar instantáneamente desde la caché en memoria (0ms)
    lines.forEach(l => {
        const t = (l.text || '').trim();
        if ((!l.translation || l.translation.trim().length === 0) && lyricsTransCache[t]) {
            l.translation = lyricsTransCache[t];
        }
    });

    // 2. Extraer textos únicos que realmente necesitan traducción
    const uniqueToTranslate = Array.from(new Set(
        lines
            .map(l => (l.text || '').trim())
            .filter(t => t.length > 1 && (!lyricsTransCache[t] || lyricsTransCache[t].trim().length === 0))
    ));

    if (uniqueToTranslate.length === 0) {
        lines.forEach(l => {
            const t = (l.text || '').trim();
            if (lyricsTransCache[t]) l.translation = lyricsTransCache[t];
        });
        return lines;
    }

    // 3. Traducir en lotes usando múltiples parámetros &q= (garantiza correspondencia 1 a 1 exacta sin desajustes)
    const BATCH_SIZE = 25;
    for (let i = 0; i < uniqueToTranslate.length; i += BATCH_SIZE) {
        const chunk = uniqueToTranslate.slice(i, i + BATCH_SIZE);
        const qParams = chunk.map(txt => `q=${encodeURIComponent(txt)}`).join('&');
        const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=es&${qParams}`;
        
        try {
            const res = await fetch(url, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
                signal: AbortSignal.timeout(6000)
            });
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data)) {
                    data.forEach((item, idx) => {
                        const orig = chunk[idx];
                        if (!orig) return;
                        let trans = '';
                        if (Array.isArray(item) && item[0]) {
                            trans = String(item[0]).trim();
                        } else if (typeof item === 'string') {
                            trans = item.trim();
                        }
                        if (trans && trans.length > 0) {
                            lyricsTransCache[orig] = trans;
                        }
                    });
                }
            }
        } catch(e) {
            console.warn('[TRANSLATE] Error traduciendo bloque:', e.message);
        }
        if (i + BATCH_SIZE < uniqueToTranslate.length) {
            await new Promise(r => setTimeout(r, 80));
        }
    }

    // 4. Mapear todas las traducciones a todas las líneas
    lines.forEach(l => {
        const t = (l.text || '').trim();
        if (lyricsTransCache[t]) {
            l.translation = lyricsTransCache[t];
        }
    });

    // Guardar caché de traducciones de forma no bloqueante
    fs.writeFile(LYRICS_CACHE_FILE, JSON.stringify(lyricsTransCache, null, 2), 'utf8', (err) => {
        if (err) console.error('Error guardando caché de traducciones:', err.message);
    });

    return lines;
}










async function fetchWikiSummary(artist, title) {
    try {
        const query = encodeURIComponent(`${title} ${artist} song`);
        const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${query}&format=json&origin=*`;
        const res = await fetch(searchUrl, { signal: AbortSignal.timeout(3500) });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.query && data.query.search && data.query.search.length > 0) {
            const pageTitle = data.query.search[0].title;
            const pageUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=true&explaintext=true&titles=${encodeURIComponent(pageTitle)}&format=json&origin=*`;
            const pRes = await fetch(pageUrl, { signal: AbortSignal.timeout(3500) });
            if (!pRes.ok) return null;
            const pData = await pRes.json();
            const pages = pData.query.pages;
            const pageId = Object.keys(pages)[0];
            return pages[pageId].extract || null;
        }
    } catch (e) {
        return null;
    }
    return null;
}

function isGenericAnalysis(analysis) {
    if (!analysis) return true;
    if (!analysis.sections || analysis.sections.length === 0) return true;
    if (analysis.synopsis && analysis.synopsis.includes("es una pieza fundamental dentro de su género")) return true;
    if (analysis.sections[0] && analysis.sections[0].points && analysis.sections[0].points[0] && analysis.sections[0].points[0].name === "El punto de inflexión creativo") return true;
    return false;
}

function syncMetadataFromGemini(artist, title, geminiData) {
    if (!artist || !geminiData) return null;
    const cleanT = cleanTrackTitle(title);
    const primaryArtist = artist.split(/[,&]/)[0].replace(/\bfeat\.?.*$/i, '').trim();

    const mKey1 = `${artist} - ${title}`.toLowerCase();
    const mKey2 = `${artist} - ${cleanT}`.toLowerCase();
    const mKey3 = `${primaryArtist} - ${cleanT}`.toLowerCase();
    const mKey4 = `${primaryArtist} - ${title}`.toLowerCase();
    const mKey5 = cleanT.toLowerCase();

    const currentMeta = getTrackMetadata(artist, title) || {};
    const isCompilation = (a) => !a || /\b(greatest hits|best of|esencial|the essential|the best|antolog|recopilator|éxitos|exitos|colecci|superéxitos|collection|singles|definitive|the hits|platinum|gold)\b/i.test(a);

    const rawGemAlbum = geminiData.originalAlbum || geminiData.album || '';
    let verifiedAlbum = cleanAlbumTitle(rawGemAlbum);

    // Descartar si el nuevo álbum es una BSO ajena genérica o lista de varios artistas (PERO permitir BSOs icónicas donde el artista es protagonista como The Bodyguard, Purple Rain, 8 Mile, etc.)
    const isBadAlbum = (a) => /\b(les nuits fauves|various artists|varios artistas|list of)\b/i.test(a);
    if (isBadAlbum(verifiedAlbum) && currentMeta.album && !isBadAlbum(currentMeta.album)) {
        verifiedAlbum = currentMeta.album;
    }

    const prevYear = parseInt(currentMeta.releaseYear || currentMeta.year, 10) || 0;
    const newYear = parseInt(geminiData.releaseYear || geminiData.year, 10) || 0;
    // Si la canción ya tenía un año clásico/antiguo (< 2005) y el nuevo viene con fecha muy posterior (> prevYear + 5), conservar el año original
    let verifiedYear = (prevYear > 1950 && newYear > prevYear + 5) 
        ? String(prevYear) 
        : String(newYear || prevYear || '2000').trim();

    const verifiedDate = String(geminiData.releaseDate || currentMeta.releaseDate || `${verifiedYear}-01-01`).trim();
    const verifiedComposers = String(geminiData.composers || currentMeta.composers || artist).trim();

    // Sello: conservar el que ya tenía si el nuevo es genérico
    let verifiedLabel = String(geminiData.label || '').trim();
    if (!verifiedLabel || verifiedLabel === 'Sello Discográfico Principal') {
        verifiedLabel = currentMeta.label || 'Sello Discográfico Principal';
    }

    // Género: conservar el que ya tenía si el nuevo es genérico
    let verifiedGenre = String(geminiData.genre || '').trim();
    if (!verifiedGenre || verifiedGenre === 'Pop / Rock / Dance') {
        verifiedGenre = currentMeta.genre || 'Pop / Rock / Dance';
    }

    const prevAlbum = currentMeta.album || '';
    const finalAlbum = verifiedAlbum || prevAlbum || 'Álbum Oficial';

    const updated = {
        ...currentMeta,
        title: currentMeta.title || cleanT,
        displayTitle: currentMeta.displayTitle || cleanT,
        artist: currentMeta.artist || artist,
        album: finalAlbum,
        releaseYear: verifiedYear,
        releaseDate: verifiedDate,
        year: verifiedYear,
        date: verifiedDate,
        composers: verifiedComposers,
        label: verifiedLabel,
        genre: verifiedGenre,
        geminiEnriched: true
    };

    metadataCache[mKey1] = updated;
    metadataCache[mKey2] = updated;
    metadataCache[mKey3] = updated;
    metadataCache[mKey4] = updated;
    metadataCache[mKey5] = updated;

    saveMetadataCache();
    invalidatePlaylistsCache();
    return updated;
}

async function enrichTrackMetadataWithGemini(artist, title) {
    const cleanT = cleanTrackTitle(title);
    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) throw new Error('GEMINI_API_KEY no configurada');

    const prompt = `Actúa como musicólogo y documentalista musical experto en la discografía y créditos oficiales.
Para la canción "${cleanT}" del artista o grupo "${artist}":

Determina los metadatos canónicos y originales de esta canción:
1. "originalAlbum": El título exacto del ÁLBUM DE ESTUDIO ORIGINAL en el que se publicó por primera vez esta versión de ${artist} (o si fue un single debut/BSO estelar como 'The Bodyguard' para Whitney Houston, indica dicho álbum original).
   ¡ESTRICTAMENTE PROHIBIDO poner discos recopilatorios, grandes éxitos, 'Greatest Hits', 'Best Of', 'Esencial', recopilaciones digitales o directos! (Por ejemplo, para "Hoy no me puedo levantar" de Mecano, pon "Mecano", NUNCA "Esencial Mecano").
2. "releaseYear": Año exacto del lanzamiento de la versión de ${artist} (ej: para Whitney Houston es "1992", no "1974").
3. "releaseDate": Fecha de lanzamiento de esta grabación en formato YYYY-MM-DD si se conoce, o YYYY-01-01.
4. "composers": Nombres de los compositores y autores reales de la obra (personas físicas, ej: "Dolly Parton" para 'I Will Always Love You', "José María Cano, Nacho Cano" para temas de Mecano).
5. "label": Sello discográfico de la edición de ${artist} (ej: "Arista Records" para Whitney Houston, "Columbia", etc.).
6. "genre": Género musical preciso de esta versión (ej: "R&B / Soul / Pop Ballad").

REGLA DE ORO DE VERSIONES / COVERS (CRÍTICO):
Si la canción es una versión o cover interpretada por ${artist} (como 'I Will Always Love You' cantada por Whitney Houston, 'Knockin' on Heaven's Door' por Guns N' Roses, 'Hurt' por Johnny Cash, 'Respect' por Aretha Franklin):
- El 'originalAlbum', 'releaseYear', 'releaseDate', 'label' y 'genre' DEBEN CORRESPONDER OBLIGATORIAMENTE A LA GRABACIÓN / VERSIÓN DEL ARTISTA SOLICITADO (${artist}). NUNCA atribuyas el álbum, año ni sello de la versión anterior de otro artista.
- En 'composers' sí debes indicar los autores reales de la composición musical.

Responde ÚNICAMENTE en JSON válido con esta estructura:
{
  "artist": "${artist}",
  "title": "${cleanT}",
  "originalAlbum": "...",
  "releaseYear": "...",
  "releaseDate": "...",
  "composers": "...",
  "label": "...",
  "genre": "..."
}`;

    const geminiModels = [
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3-flash-preview',
        'gemini-flash-latest'
    ];

    let geminiData = null;
    for (const model of geminiModels) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
                }),
                signal: AbortSignal.timeout(15000)
            });

            if (response.ok) {
                const data = await response.json();
                const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
                if (text) {
                    geminiData = JSON.parse(text);
                    if (geminiData && (geminiData.originalAlbum || geminiData.composers)) break;
                }
            } else if (response.status === 429) {
                console.warn(`[Gemini Metadata] Cuota excedida en ${model}, probando siguiente...`);
            }
        } catch(e) {
            console.warn(`[Gemini Metadata] Fallo en ${model}: ${e.message}`);
        }
    }

    if (!geminiData) {
        console.warn(`[METADATA] Gemini no disponible o cuota agotada. Consultando Wikipedia y MusicBrainz para "${artist} - ${title}"...`);
        try {
            geminiData = await fetchTrackMetadataFromWikiAndMB(artist, title);
        } catch(wikiErr) {
            console.error('[METADATA] Error consultando Wikipedia/MusicBrainz:', wikiErr.message);
        }
    }

    if (!geminiData) throw new Error('No se pudo obtener respuesta de Gemini, Wikipedia ni MusicBrainz para los metadatos');

    const updated = syncMetadataFromGemini(artist, title, geminiData);

    // Si el álbum original es conocido y diferente al anterior, intentar buscar la carátula en HD del álbum original en Deezer
    if (updated && updated.album && updated.album !== 'Álbum Desconocido' && updated.album !== 'Álbum') {
        try {
            const primaryArtist = (artist || '').split(/[,&]/)[0].replace(/\bfeat\.?.*$/i, '').trim();
            const queries = [`${primaryArtist} ${updated.album}`];
            if (primaryArtist.toLowerCase() !== artist.toLowerCase()) {
                queries.push(`${artist} ${updated.album}`);
            }

            for (const q of queries) {
                const albQ = encodeURIComponent(q);
                const dzRes = await fetch(`https://api.deezer.com/search/album?q=${albQ}&limit=4`, { signal: AbortSignal.timeout(3500) });
                if (dzRes.ok) {
                    const dzData = await dzRes.json();
                    if (dzData.data && dzData.data.length > 0) {
                        const firstMatch = dzData.data[0];
                        const cov = firstMatch.cover_xl || firstMatch.cover_big;
                        if (cov) {
                            updated.coverUrl = cov;
                            const mKey1 = `${artist} - ${title}`.toLowerCase();
                            const mKey2 = `${artist} - ${cleanT}`.toLowerCase();
                            const mKey3 = cleanT.toLowerCase();
                            metadataCache[mKey1] = updated;
                            metadataCache[mKey2] = updated;
                            metadataCache[mKey3] = updated;
                            saveMetadataCache();
                            break;
                        }
                    }
                }
            }
        } catch(e) {}
    }

    invalidatePlaylistsCache();
    return updated;
}

async function generateGeminiAnalysis(artist, title, album, year) {
    const cleanT = cleanTrackTitle(title);
    const geminiKey = process.env.GEMINI_API_KEY;

    if (geminiKey) {
        const prompt = `Instrucciones para análisis técnico, musicológico y forense de canciones:
Actúa como un productor musical, musicólogo e ingeniero de sonido experto. Realiza un análisis exhaustivo y técnico en profundidad de la canción "${cleanT}" de ${artist}.${(album && album !== "Álbum Desconocido" && album !== "N/A") ? ` (Álbum confirmado del catálogo: "${album}"${(year && year !== "2000" && year !== "N/A") ? `, Año: ${year}` : ""})` : ""}

IMPORTANTE - REGLA DE ORO DE METADATOS Y ÁLBUM:
Determina con rigor enciclopédico los metadatos canónicos de su lanzamiento ORIGINAL:
1. "originalAlbum": El título exacto del ÁLBUM DE ESTUDIO ORIGINAL en el que se editó por primera vez esta versión de ${artist} (o si fue un single debut/BSO estelar como 'The Bodyguard' para Whitney Houston, indica dicho álbum original).
   ¡ESTRICTAMENTE PROHIBIDO incluir recopilatorios de grandes éxitos, 'Greatest Hits', 'Best Of', 'Esencial', 'Antología', reediciones tardías o directos! (Ejemplo: para "Hoy no me puedo levantar" de Mecano, el álbum original es "Mecano", NUNCA "Esencial Mecano").
2. "releaseYear": Año exacto del lanzamiento de la versión de ${artist} (ej: para Whitney Houston es "1992", no "1974").
3. "releaseDate": Fecha de lanzamiento original (YYYY-MM-DD o YYYY-01-01).
4. "composers": Nombres de los compositores y autores reales (personas físicas, ej: "Dolly Parton" para 'I Will Always Love You', "José María Cano, Nacho Cano" para Mecano).
5. "label": Sello discográfico de la edición de ${artist} (ej: "Arista Records" para Whitney Houston, "Columbia", etc.).
6. "genre": Género musical preciso de esta versión (ej: "R&B / Soul / Pop Ballad").

REGLA DE ORO DE VERSIONES / COVERS (CRÍTICO):
Si la canción es una versión o cover interpretada por ${artist} (como 'I Will Always Love You' cantada por Whitney Houston, 'Knockin' on Heaven's Door' por Guns N' Roses, 'Hurt' por Johnny Cash, 'Respect' por Aretha Franklin):
- El 'originalAlbum', 'releaseYear', 'releaseDate', 'label' y 'genre' DEBEN CORRESPONDER OBLIGATORIAMENTE A LA GRABACIÓN / VERSIÓN DEL ARTISTA SOLICITADO (${artist}). NUNCA atribuyas el álbum, año ni sello de la versión anterior de otro artista.
- En 'composers' sí debes indicar los autores reales de la composición musical.

Protocolo de verificación y cero alucinaciones (Estricto):
- Prohibido inventar datos técnicos: Si no hay registros documentados sobre estudio exacto, modelos de micrófonos o consolas, haz un análisis acústico deductivo indicando con claridad que es una deducción basada en la escucha.
- Honestidad sobre repercusión: Si el tema es independiente o de nicho, dilo abiertamente en lugar de fabricar un impacto ficticio.
- Veracidad de la letra: Cita textualmente fragmentos reales en su idioma original con lecciones de vocabulario o dobles sentidos.

Debes responder ÚNICAMENTE con un objeto JSON válido con esta estructura exacta:
{
  "title": "${cleanT}",
  "artist": "${artist}",
  "year": "Año original",
  "album": "Título exacto del ÁLBUM DE ESTUDIO ORIGINAL",
  "originalAlbum": "Título exacto del ÁLBUM DE ESTUDIO ORIGINAL",
  "releaseYear": "Año original",
  "releaseDate": "YYYY-MM-DD",
  "composers": "Nombres de los compositores reales",
  "label": "Sello discográfico original",
  "genre": "Género musical específico",
  "synopsis": "Sinopsis técnica de entrada directa (3-5 líneas) resumiendo la tesis sónica y la trascendencia de la obra...",
  "sections": [
    {
      "title": "1. Anatomía Musical y Producción de Estudio",
      "icon": "fa-sliders",
      "text": "Análisis de instrumentos clave, capas de pistas, arreglos, frecuencias (subgraves, medios, agudos), técnicas de grabación, procesadores, compresión, reverberación, saturación y labor del productor e ingenieros..."
    },
    {
      "title": "2. Análisis Lírico y Desglose Verso a Verso",
      "icon": "fa-align-left",
      "text": "Temática central, trasfondo psicológico o contexto real. Selección de estrofas clave (apertura, estribillo, puente/coda) citadas textualmente en su idioma original con lecciones de vocabulario, dobles sentidos y autopsia verso a verso..."
    },
    {
      "title": "3. Narrativa Visual y Videoclip",
      "icon": "fa-film",
      "text": "Dirección, fotografía, concepto artístico y simbolismo del vídeo oficial. (Si no existe, indícalo de forma explícita y analiza la identidad visual, portada o estética)..."
    },
    {
      "title": "4. Impacto Cultural y Curiosidades",
      "icon": "fa-award",
      "text": "Rendimiento comercial, listas, sincronizaciones, anécdotas documentadas y honestidad sobre repercusión real..."
    }
  ]
}`;

        const payload = JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
                responseMimeType: "application/json",
                temperature: 0.5
            }
        });

        const geminiModels = [
            'gemini-3.5-flash-lite',
            'gemini-3.1-flash-lite',
            'gemini-3.6-flash',
            'gemini-3.5-flash',
            'gemini-3.8-flash',
            'gemini-3.7-flash',
            'gemini-3-flash-preview',
            'gemini-flash-latest'
        ];

        for (const model of geminiModels) {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
            try {
                const response = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: payload,
                    signal: AbortSignal.timeout(25000)
                });

                if (response.ok) {
                    const data = await response.json();
                    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (text) {
                        const parsed = JSON.parse(text);
                        if (parsed && parsed.synopsis && parsed.sections) {
                            try {
                                syncMetadataFromGemini(artist, title, parsed);
                            } catch(errSync) {
                                console.error('[Gemini Analysis] Error sync metadata:', errSync.message);
                            }
                            return parsed;
                        }
                    }
                } else if (response.status === 429) {
                    console.warn(`⚠️ Cuota agotada en modelo [${model}]. Probando siguiente...`);
                } else {
                    const errText = await response.text();
                    console.error(`[Gemini API error ${response.status} en ${model}]:`, errText);
                }
            } catch (e) {
                console.error(`[Gemini API catch en ${model}]:`, e.message);
            }
        }
    }

    // Fallback to Ollama if OMEN is reachable
    try {
        const ollamaHost = IS_RUNNING_ON_OMEN ? 'http://127.0.0.1:11434' : 'http://100.95.0.24:11434';
        const ollamaRes = await fetch(`${ollamaHost}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: "llama3.2:latest",
                prompt: `Genera análisis musical profundo en formato JSON para "${cleanT}" de ${artist} con title, artist, year, album, synopsis, sections (title, icon, text, points).`,
                stream: false,
                format: "json"
            }),
            signal: AbortSignal.timeout(15000)
        });
        if (ollamaRes.ok) {
            const odata = await ollamaRes.json();
            if (odata.response) {
                const parsed = JSON.parse(odata.response);
                if (parsed && parsed.synopsis && parsed.sections) return parsed;
            }
        }
    } catch(e) {}

    return generateDeepModularAnalysis(artist, cleanT, album, year);
}

function generateDeepModularAnalysis(artist, title, album, year, wikiExtract) {
    const cleanT = cleanTrackTitle(title);
    let synopsis = `"${cleanT}" (${year || 'Clásico'}) de ${artist} es una pieza fundamental dentro de su género, destacando por su precisión melódica, su arquitectura sonora y un impacto duradero que la mantiene como referencia imprescindible.`;
    
    if (wikiExtract && wikiExtract.length > 80) {
        const firstSentence = wikiExtract.split('.')[0] + '.';
        synopsis = `"${cleanT}" (${year || 'Clásico'}) de ${artist}: ${firstSentence} Un tema indispensable que marcó una etapa definitoria en la evolución musical de su época.`;
    }

    const sections = [
        {
            title: `El Origen & Trayectoria: La consagración de ${artist}`,
            icon: "fa-book-open",
            text: `Compuesta en un momento crucial en la carrera de ${artist}, "${cleanT}" surgió de la necesidad de consolidar una identidad sonora propia. Las sesiones de grabación combinaron ideas melódicas directas con una búsqueda obsesiva por un sonido memorable y reconocible desde los primeros compases.`,
            points: [
                {
                    name: "El punto de inflexión creativo",
                    desc: `El tema no solo definió el álbum en el que fue incluido, sino que redefinió las expectativas comerciales de la banda, convirtiéndose en el estándar con el que se medirían sus producciones posteriores.`
                }
            ]
        },
        {
            title: "La Anatomía Musical: Estructura, Texturas & Producción",
            icon: "fa-drum",
            text: `La producción de "${cleanT}" destaca por un equilibrio quirúrgico entre la pegada rítmica y la elegancia armónica:`,
            points: [
                {
                    name: "La base rítmica y el tempo",
                    desc: `Construida sobre una línea rítmica envolvente, la canción utiliza dinámicas de tensión y desahogo que atrapan al oyente desde la introducción hasta el clímax final.`
                },
                {
                    name: "Capas de instrumentación y arreglos",
                    desc: `El uso contrastado de instrumentos orgánicos y texturas contemporáneas genera una calidez sonora que resiste el paso del tiempo sin sonar desfasada.`
                },
                {
                    name: "El gancho melódico (Hook)",
                    desc: `El estribillo explota con una melodía vocal expansiva y sumamente adictiva, diseñada milimétricamente para conectar con el público y resonar en grandes recintos.`
                }
            ]
        },
        {
            title: "La Lírica y el Mensaje: Emoción y Resonancia Universal",
            icon: "fa-quote-left",
            text: `Líricamente, "${cleanT}" aborda vivencias y emociones con las que el oyente conecta de forma inmediata, alejándose de los tópicos superficiales para profundizar en el anhelo, la resiliencia y la experiencia humana.`,
            points: [
                {
                    name: "La narrativa vocal",
                    desc: `La interpretación de ${artist} aporta una autenticidad cruda donde cada verso refuerza la carga emotiva de la instrumentación.`
                }
            ]
        },
        {
            title: "El Impacto Cultural & Legado",
            icon: "fa-trophy",
            text: `Con millones de reproducciones en radio y plataformas de streaming, "${cleanT}" se mantiene como un himno atemporal dentro de la discografía de ${artist} y una de las composiciones más celebradas de su generación.`,
            points: [
                {
                    name: "Permanencia en el imaginario colectivo",
                    desc: `El tema ha trascendido su época de lanzamiento, siendo versionado, sampleado y celebrado en directo como uno de los momentos cumbre en los conciertos de ${artist}.`
                }
            ]
        }
    ];

    return {
        title: cleanT,
        artist: artist,
        year: year || "2000",
        album: album || "Álbum Principal",
        synopsis: synopsis,
        sections: sections
    };
}

async function resolveTrackMetadataOnline(artist, rawTitle) {
    const cleanT = cleanTrackTitle(rawTitle);
    const primaryArtist = (artist || '').split(',')[0].split('&')[0].trim();
    
    let deezerMeta = null;
    let itunesMeta = null;

    const COMPILATION_OR_DERIVATIVE = /\b(super hits|greatest hits|best of|the best|the very best|the hits|all the hits|smash hits|mega hits|top hits|chart hits|number 1|number one|party hits|club hits|disco hits|retro hits|love songs|ballads|éxitos|exitos|grandes éxitos|grandes exitos|superéxitos|superexitos|todo éxitos|sus grandes éxitos|canciones de oro|lo mejor|lo mejor de|colección|coleccion|collection|anthology|antología|antologia|definitive|ultimate|the ultimate|essential|the essential|complete|the complete|singles|the singles|the platinum|platinum collection|gold collection|gold|platino|soundtrack|music from|motion picture|original soundtrack|b\.s\.o\.|ost|workout|fitness|training|aerobics|gym|various artists|varios artistas|recopilatorio|tribute|tributo|karaoke|pub songs)\b/i;
    const NON_ORIGINAL_PATTERN = /\b(remix|remaster|remastered|live|acoustic|unplugged|demo|mono|stereo|sped up|slowed|revisited|version \d{4}|dub|radio edit|club edit|extended mix)\b/i;

    const normText = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
    const normArt = normText(primaryArtist);
    const normSong = normText(cleanT);

    // 1. Consultar Apple Music / iTunes (referencia histórica para álbumes de estudio originales)
    try {
        const q = encodeURIComponent(`${primaryArtist} ${cleanT}`);
        const itRes = await fetch(`https://itunes.apple.com/search?term=${q}&entity=song&limit=25`, { signal: AbortSignal.timeout(5000) });
        if (itRes.ok) {
            const itData = await itRes.json();
            if (itData.results && itData.results.length > 0) {
                // Filtrar por artista compatible
                const matchingArtist = itData.results.filter(r => {
                    const rArt = normText(r.artistName || '');
                    return rArt.includes(normArt) || normArt.includes(rArt);
                });
                const pool = matchingArtist.length > 0 ? matchingArtist : itData.results;

                // Filtrar por coincidencia estricta de título
                const matchingTitle = pool.filter(r => {
                    const rClean = cleanTrackTitle(r.trackName || '');
                    const rNorm = normText(rClean);
                    return rNorm === normSong || (rNorm.length > 4 && (rNorm.includes(normSong) || normSong.includes(rNorm)));
                });
                const songPool = matchingTitle.length > 0 ? matchingTitle : pool;

                // Filtrar canciones de estudio limpias
                const cleanSongs = songPool.filter(r => !NON_ORIGINAL_PATTERN.test(r.trackName || ''));
                const candidatePool = cleanSongs.length > 0 ? cleanSongs : songPool;

                // Ordenar: primero álbumes de estudio (no compilaciones ni recopilatorios), luego fecha más antigua
                candidatePool.sort((a, b) => {
                    const aComp = COMPILATION_OR_DERIVATIVE.test(a.collectionName || '') || /various artists/i.test(a.collectionArtistName || '');
                    const bComp = COMPILATION_OR_DERIVATIVE.test(b.collectionName || '') || /various artists/i.test(b.collectionArtistName || '');
                    if (aComp !== bComp) return aComp ? 1 : -1;

                    const aDate = a.releaseDate || '9999';
                    const bDate = b.releaseDate || '9999';
                    return aDate.localeCompare(bDate);
                });

                const best = candidatePool[0];
                if (best) {
                    const rDate = (best.releaseDate || '').split('T')[0] || null;
                    const rYear = rDate ? rDate.split('-')[0] : null;
                    itunesMeta = {
                        title: cleanT,
                        displayTitle: cleanT,
                        artist: best.artistName || artist,
                        album: cleanAlbumTitle(best.collectionName || ''),
                        year: rYear,
                        date: rDate,
                        coverUrl: best.artworkUrl100 ? best.artworkUrl100.replace('100x100bb', '1000x1000bb') : null,
                        durationMs: best.trackTimeMillis || 210000,
                        source: 'Apple Music / iTunes'
                    };
                }
            }
        }
    } catch(e) {}

    // 2. Consultar Deezer: Si iTunes ya identificó el álbum de estudio original, buscar la carátula HD 1000x1000 de ese álbum
    try {
        if (itunesMeta && itunesMeta.album && itunesMeta.album !== 'Álbum Desconocido') {
            const albQ = encodeURIComponent(`${primaryArtist} ${itunesMeta.album}`);
            const dzAlbRes = await fetch(`https://api.deezer.com/search/album?q=${albQ}&limit=5`, { signal: AbortSignal.timeout(4000) });
            if (dzAlbRes.ok) {
                const albData = await dzAlbRes.json();
                if (albData.data && albData.data.length > 0) {
                    const matchingAlb = albData.data.find(a => {
                        const aArt = normText((a.artist && a.artist.name) || '');
                        return aArt.includes(normArt) || normArt.includes(aArt);
                    }) || albData.data[0];
                    if (matchingAlb) {
                        const cover = matchingAlb.cover_xl || matchingAlb.cover_big;
                        if (cover) {
                            deezerMeta = {
                                title: cleanT,
                                displayTitle: cleanT,
                                artist: (matchingAlb.artist && matchingAlb.artist.name) || artist,
                                album: cleanAlbumTitle(matchingAlb.title || itunesMeta.album),
                                year: itunesMeta.year,
                                date: itunesMeta.date,
                                coverUrl: cover,
                                durationMs: itunesMeta.durationMs,
                                source: 'Deezer API'
                            };
                        }
                    }
                }
            }
        }

        // Si Deezer no encontró el álbum exacto, buscar por canción pero descartando artistas no afines y compilaciones
        if (!deezerMeta) {
            const q = encodeURIComponent(`${primaryArtist} ${cleanT}`);
            const dzRes = await fetch(`https://api.deezer.com/search?q=${q}&limit=10`, { signal: AbortSignal.timeout(5000) });
            if (dzRes.ok) {
                const dzData = await dzRes.json();
                if (dzData.data && dzData.data.length > 0) {
                    const matchingDz = dzData.data.filter(t => {
                        const tArt = normText((t.artist && t.artist.name) || '');
                        return tArt.includes(normArt) || normArt.includes(tArt);
                    });
                    const dzPool = matchingDz.length > 0 ? matchingDz : dzData.data;

                    dzPool.sort((a, b) => {
                        const aComp = COMPILATION_OR_DERIVATIVE.test((a.album && a.album.title) || '');
                        const bComp = COMPILATION_OR_DERIVATIVE.test((b.album && b.album.title) || '');
                        if (aComp !== bComp) return aComp ? 1 : -1;
                        return 0;
                    });

                    const item = dzPool[0];
                    let albTitle = item.album ? cleanAlbumTitle(item.album.title) : null;
                    let cover = item.album ? (item.album.cover_xl || item.album.cover_big || item.album.cover_medium) : null;
                    if (cover && albTitle) {
                        deezerMeta = {
                            title: cleanT,
                            displayTitle: cleanT,
                            artist: (item.artist && item.artist.name) || artist,
                            album: albTitle,
                            year: null,
                            date: null,
                            coverUrl: cover,
                            durationMs: (item.duration || 210) * 1000,
                            source: 'Deezer API'
                        };
                    }
                }
            }
        }
    } catch(e) {}

    if (!deezerMeta && !itunesMeta) return null;

    // Priorizar el álbum de estudio original detectado por iTunes
    const album = (itunesMeta && itunesMeta.album && itunesMeta.album !== 'Álbum Desconocido') 
        ? itunesMeta.album 
        : ((deezerMeta && deezerMeta.album && deezerMeta.album !== 'Álbum Desconocido') ? deezerMeta.album : 'Álbum Oficial');
        
    const coverUrl = (deezerMeta && deezerMeta.coverUrl) || (itunesMeta && itunesMeta.coverUrl);
    const year = (itunesMeta && itunesMeta.year) || (deezerMeta && deezerMeta.year) || '2000';
    const date = (itunesMeta && itunesMeta.date) || (deezerMeta && deezerMeta.date) || `${year}-01-01`;
    const durationMs = (itunesMeta && itunesMeta.durationMs) || (deezerMeta && deezerMeta.durationMs) || 210000;

    return {
        title: cleanT,
        displayTitle: cleanT,
        artist: artist,
        album: album,
        year: year,
        date: date,
        releaseYear: year,
        releaseDate: date,
        coverUrl: coverUrl,
        durationMs: durationMs,
        source: deezerMeta ? 'Deezer + Apple Music Resolver' : 'Apple Music Resolver'
    };
}

let isEnrichingCatalog = false;
async function autoEnrichCatalogInBackground() {
    if (isEnrichingCatalog) return;
    isEnrichingCatalog = true;
    try {
        let playlistsData = {};
        if (fs.existsSync(OMEN_CACHE_PATH)) {
            try {
                playlistsData = JSON.parse(fs.readFileSync(OMEN_CACHE_PATH, 'utf8'));
            } catch(e){}
        }
        
        let enrichedCount = 0;
        let analyzedCount = 0;

        for (const [listName, tracks] of Object.entries(playlistsData)) {
            if (!Array.isArray(tracks)) continue;
            for (const item of tracks) {
                const artist = Array.isArray(item) ? item[0] : item.artist;
                const rawTitle = Array.isArray(item) ? item[1] : item.title;
                if (!artist || !rawTitle) continue;

                const cleanT = cleanTrackTitle(rawTitle);
                const meta = getTrackMetadata(artist, rawTitle);
                
                const needsMetadata = !meta || !meta.coverUrl || !meta.album || meta.album === 'Álbum Desconocido' || meta.year === '2000' || !meta.date;
                const needsAnalysis = !findAnalysisForTrack(artist, rawTitle) && !findAnalysisForTrack(artist, cleanT);

                if (needsMetadata) {
                    try {
                        const resolved = await resolveTrackMetadataOnline(artist, rawTitle);
                        if (resolved) {
                            const mKey1 = `${artist} - ${rawTitle}`.toLowerCase();
                            const mKey2 = `${artist} - ${cleanT}`.toLowerCase();
                            const mKey3 = `${cleanT}`.toLowerCase();
                            metadataCache[mKey1] = resolved;
                            metadataCache[mKey2] = resolved;
                            metadataCache[mKey3] = resolved;
                            enrichedCount++;

                            if (needsAnalysis || isGenericAnalysis(findAnalysisForTrack(artist, cleanT))) {
                                const wiki = await fetchWikiSummary(artist, cleanT);
                                const analysis = generateDeepModularAnalysis(artist, cleanT, resolved.album, resolved.year, wiki);
                                cachedAnalyses[`${artist} - ${cleanT}`] = analysis;
                                cachedAnalyses[`${artist} - ${rawTitle}`] = analysis;
                                analyzedCount++;
                            }
                        }
                    } catch(e) {
                        console.error(`Error auto-resolviendo metadata para ${artist} - ${rawTitle}:`, e.message);
                    }
                    await new Promise(r => setTimeout(r, 250));
                } else if (needsAnalysis) {
                    try {
                        const wiki = await fetchWikiSummary(artist, cleanT);
                        const analysis = generateDeepModularAnalysis(artist, cleanT, meta.album || 'Álbum', meta.year || '2000', wiki);
                        cachedAnalyses[`${artist} - ${cleanT}`] = analysis;
                        cachedAnalyses[`${artist} - ${rawTitle}`] = analysis;
                        analyzedCount++;
                    } catch(e) {}
                    await new Promise(r => setTimeout(r, 200));
                }

                // Persistir progreso cada 10 canciones procesadas
                if ((enrichedCount + analyzedCount) > 0 && (enrichedCount + analyzedCount) % 10 === 0) {
                    saveMetadataCache();
                    saveAnalysesDb();
                }
            }
        }

        if (enrichedCount > 0 || analyzedCount > 0) {
            saveMetadataCache();
            saveAnalysesDb();
            console.log(`✨ [AUTO-ENRICHER] Catálogo actualizado: ${enrichedCount} canciones enriquecidas con metadatos/carátula y ${analyzedCount} nuevos análisis.`);
        }
    } catch(e) {
        console.error("Error en autoEnrichCatalogInBackground:", e.message);
    } finally {
        isEnrichingCatalog = false;
    }
}

function cleanAlbumTitle(rawAlbum) {
    if (!rawAlbum) return 'Álbum Desconocido';
    let clean = rawAlbum
        .replace(/\s*[([]\s*\d+\w*\s*anniversary.*?[)]]/gi, '')
        .replace(/\s*-\s*\d+\w*\s*anniversary.*/gi, '')
        .replace(/\s*[([]\s*legacy\s*edition.*?[)]]/gi, '')
        .replace(/\s*-\s*legacy\s*edition.*/gi, '')
        .replace(/\s*[([]\s*digital\s*album.*?[)]]/gi, '')
        .replace(/\s*[([]\s*mp3\s*album.*?[)]]/gi, '')
        .replace(/\s*\(Digital Deluxe.*?\)/i, '')
        .replace(/\s*\(Deluxe.*?\)/i, '')
        .replace(/\s*\(Expanded.*?\)/i, '')
        .replace(/\s*\(Remastered.*?\)/i, '')
        .replace(/\s*\(Super Deluxe.*?\)/i, '')
        .replace(/\s*\(Anniversary.*?\)/i, '')
        .replace(/\s*\(Special Edition.*?\)/i, '')
        .replace(/\s*\(Bonus.*?\)/i, '')
        .replace(/\s*\(.*remaster.*\)/i, '')
        .replace(/\s*\(.*acoustic.*\)/i, '')
        .replace(/\s*\(.*remix.*\)/i, '')
        .replace(/\s*\(.*live.*\)/i, '')
        .replace(/\s*-\s*Deluxe.*/i, '')
        .replace(/\s*-\s*Expanded.*/i, '')
        .replace(/\s*-\s*Remastered.*/i, '')
        .replace(/\s*-\s*Remaster.*/i, '')
        .replace(/\s*-\s*\d{4}\s*remaster.*/i, '')
        .replace(/\s*-\s*Live.*/i, '')
        .replace(/\s*-\s*Acoustic.*/i, '')
        .trim();
    return clean || rawAlbum;
}

function parseLrc(lrcText) {
    if (!lrcText) return null;
    const lines = lrcText.split(/\r?\n/);
    const result = [];
    const lrcRegex = /\[(\d{2}):(\d{2})[\.:](\d{2,3})\](.*)/;
    for (let line of lines) {
        const match = line.match(lrcRegex);
        if (match) {
            const m = parseInt(match[1], 10);
            const s = parseFloat(match[2] + '.' + (match[3] || '0'));
            const text = match[4].trim();
            if (text) {
                const totalSec = m * 60 + s;
                result.push({ 
                    time: (m < 10 ? '0' : '') + m + ':' + (Math.floor(s) < 10 ? '0' : '') + Math.floor(s), 
                    seconds: totalSec,
                    text: text 
                });
            }
        }
    }
    return result.length > 0 ? result : null;
}

function getTrackMetadata(artist, title) {
    if (!metadataCache || Object.keys(metadataCache).length === 0) {
        loadMetadataCache();
    }
    const cleanTitle = cleanTrackTitle(title);
    let key1 = `${artist} - ${title}`.toLowerCase();
    if (metadataCache[key1] && metadataCache[key1].coverUrl) return metadataCache[key1];

    let key2 = `${artist} - ${cleanTitle}`.toLowerCase();
    if (metadataCache[key2] && metadataCache[key2].coverUrl) return metadataCache[key2];

    let normArt = (artist || '').toLowerCase().replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '');
    let normTit = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
    let normTarget = `${normArt}${normTit}`;

    // ⚡ Búsqueda O(1) instantánea en índice de memoria (0 ms)
    const exactNorm = fastNormMetaMap.get(normTarget);
    if (exactNorm) return exactNorm;

    // ⚡ Búsqueda O(1) por título limpio
    if (normTit.length >= 4) {
        const titleMatch = fastTitleMetaMap.get(normTit);
        if (titleMatch) return titleMatch;
    }

    if (metadataCache[key1]) return metadataCache[key1];
    if (metadataCache[key2]) return metadataCache[key2];

    return {};
}





function cleanDisplayTitle(rawTitle, artist = '') {
    if (!rawTitle) return '';
    let title = String(rawTitle).trim();

    // 0. Si el título empieza por "Artista - Canción", quitar el prefijo del artista
    if (artist && title.includes(' - ')) {
        const parts = title.split(' - ');
        const candidateArtist = parts[0].trim().toLowerCase().replace(/[^a-z0-9]/g, '');
        const normArtist = String(artist).toLowerCase().replace(/[^a-z0-9]/g, '');
        if (candidateArtist.length >= 3 && (normArtist.includes(candidateArtist) || candidateArtist.includes(normArtist))) {
            title = parts.slice(1).join(' - ').trim();
        }
    }

    // 1. Quitar corchetes enteros tipo [The Official 2010 FIFA World Cup (TM) Song] o [feat. ...]
    title = title.replace(/\s*\[[^\]]+\]/g, '');

    // 2. Quitar caracteres asiáticos en paréntesis (ej. (纯享版), (강남스타일))
    title = title.replace(/\s*\([\u4e00-\u9fa5\uac00-\ud7af\u3040-\u30ff]+\)/g, '');

    // 3. Quitar enfrentamientos/versus en paréntesis (ej. (Avicii Vs. Nicky Romero), (Kungs Vs. Cookin' On 3 Burners))
    title = title.replace(/\s*\([^)]*?\b(?:Vs\.?|Versus)\b[^)]*?\)/gi, '');

    // 4. Quitar menciones promocionales, bandas sonoras, temas de películas y series tras guión o en paréntesis
    title = title.replace(/\s+-\s*(?:(?:Love\s+)?Theme\s+From|From\s+.*?Soundtrack|From\s+the\s+Film|From\s+Barbie|From\s+["“].*?["”]|from\s+the\s+series|Spider-Man:.*?|The\s+Gong\s+Gong\s+Song.*?|Operación\s+Triunfo\s+\d{4}|Serenade\s+From\s+the\s+Stars|La\s+Canción\s+Oficial.*?).*/gi, '');
    title = title.replace(/\s*[\(\[]\s*(?:The\s+Official\s+\d{4}\s+FIFA.*?|Official\s+Song\s+UEFA.*?|La\s+Canción\s+Oficial.*?|from\s+DreamWorks.*?|Fifty\s+Shades\s+Darker|Spider-Man.*?|iTunes\s+Session|From\s+.*?Soundtrack|From\s+["“].*?["”]|(?:Love\s+)?Theme\s+from\s+.*?)\s*[\)\]]/gi, '');

    // 5. Quitar videos oficiales, audios, lyric videos entre paréntesis
    title = title.replace(/\s*\(\s*(?:Official\s+(?:Music\s+)?Video|Video\s+Oficial|Music\s+Video|Official\s+Audio|Audio\s+Oficial|Lyric\s+Video|Video\s+con\s+Letra|Visualizer)\s*\)/gi, '');

    // 6. Quitar colaboraciones / feat redundantes (tanto tras guión como entre paréntesis)
    title = title.replace(/\s+-\s*(?:Featuring\s+.*|feat\.?\s+.*|ft\.?\s+.*|with\s+.*|dueto\s+con\s+.*|Prod\.\s+by\s+.*|.*?\bfeaturing\b.*)$/i, '');
    title = title.replace(/\s*\(\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)]+\)/gi, '');

    // 7. Quitar remasters, outtakes, monos y años de reedición tras guión
    title = title.replace(/\s+-\s*(?:\d{4}\s+Remaster(?:ed)?|Remaster(?:ed)?(?:\s+\d{4})?|Versi[oó]n\s+\d{4}(?:\s+Remasterizada)?|Re-Recorded(?:\s+Version)?|Remastered\s+Version|Original\s+(?:19\d\d|20\d\d)\s+Version|Mono|Studio\s+Outtake|\d{4}).*$/gi, '');

    // 8. Quitar cualquier versión técnica o corte entre paréntesis: Mix, Edit, Version, Remix, Remaster, Live, Acoustic, Dub, Instrumental
    title = title.replace(/\s*\(\s*[^)]*?\b(?:Mix|Edit|Version|Versión|Remix|Remaster(?:ed)?|Re-Recorded|Live|En\s+Directo|En\s+Vivo|Ao\s+Vivo|Acoustic|Ac[uú]stico|Ac[uú]stica|Dub|Instrumental|12["'\u201d\u2019]?|7["'\u201d\u2019]?)\b[^)]*?\)/gi, '');

    // 9. Quitar cortes técnicos, estilos o versiones de idioma tras guión (Mix, Edit, Version, Extended, Film Version, etc.)
    title = title.replace(/\s+-\s*(?:.*?\b(?:Radio\s+Edit|Radio\s+Mix|Radio\s+Version|Single\s+Version|Single\s+Mix|Album\s+Version|Original\s+Mix|Club\s+Mix|Extended\s+Mix|Extended\s+Version|Extendet\s+Version|Maxi\s+Version|Film\s+Version|Non-Film\s+Version|Remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+Remaster|Re-Recorded|Live|En\s+Directo|En\s+Vivo|Ao\s+Vivo|Acoustic|Ac[uú]stico|Remix|Edit|Extension\s+Mix|Smoked\s+Mix|Vocal\s+Mix|Full\s+Vocal\s+Mix|Extended\s+Vocal\s+Mix|Extended\s+Instrumental\s+Mix|Nico\s+Parisi\s+Mix|DJ\s+Gert\s+Mix|Cyber\s+Video\s+Mix|12["'\u201d\u2019]?(?:\s+Inch)?(?:\s+Version|\s+Mix)?|7["'\u201d\u2019]?(?:\s+Mix)?|Reprise|Renovado|Extended|Radio|Vocal\s+2\.0|Cap\.\s*\d+.*)\b.*)$/gi, '');

    // 10. Quitar cualquier Mix / Version tras guión que contenga "Mix" o "Version" al final
    title = title.replace(/\s+-\s*(?:.*?\b(?:Mix|Version|Versión)\b.*)$/gi, '');

    // 11. Quitar versiones de idioma / estilo tras guión (Spanish, Salsa, Bachata, Spanglish...)
    title = title.replace(/\s+-\s*(?:New\s+)?(?:Spanish|Spanglish|Batuspanish|European|Short|Real|Original(?:\s+B-Side)?|Bachata|Salsa|Tango|MTO|Ángeles)(?:\s+(?:Version|Versión|Mix|Remix|Edit|Audio))?.*$/gi, '');
    title = title.replace(/\s+-\s*(?:Version|Versión)\s+(?:MTO|Tango|Bachata|Salsa|Española|Spanish|\d{4}).*$/gi, '');
    title = title.replace(/\s+-\s*(?:Bachata|Salsa|Spanglish|Reprise|Renovado|Extended|Radio).*$/gi, '');

    // 12. Limpieza de paréntesis abiertos no cerrados (ej. "Mesa Que Mas Aplauda (version - Española")
    title = title.replace(/\s*\([^\)]*$/, '').trim();

    // Limpieza final de espacios o guiones colgantes
    title = title.replace(/\s+-\s*$/, '').trim();
    return title.replace(/\s+/g, ' ');
}

function cleanSoundtrackTitle(title) {
    return cleanDisplayTitle(title);
}

function cleanTrackTitle(rawTitle) {
    if (!rawTitle) return '';
    return cleanDisplayTitle(rawTitle);
}

function cleanDanceTrackTitle(rawTitle) {
    if (!rawTitle) return '';
    let t = cleanDisplayTitle(rawTitle);
    // Quitar mezclas, cortes y coletillas técnicas frecuentes en Dance / Trance / Eurodance / Makina
    t = t.replace(/\s*-\s*.*?\b(?:Mix|Edit|Version|Versión|Remix|Remaster(?:ed)?|Live|Dub|Instrumental|Club|Extended|Radio|Original|Maxi|Acoustic|Vocal|Rework|Bootleg|Vocal\s+Mix|Club\s+Mix).*/gi, '');
    t = t.replace(/\s*\(\s*[^)]*?\b(?:Mix|Edit|Version|Versión|Remix|Remaster(?:ed)?|Live|Dub|Instrumental|Club|Extended|Radio|Original|Maxi|Acoustic|Vocal|Rework|Bootleg|Vocal\s+Mix|Club\s+Mix)\b[^)]*?\)/gi, '');
    t = t.replace(/\s+-\s*$/, '').trim();
    return t.replace(/\s+/g, ' ');
}

function getArtistTokens(artistStr) {
    if (!artistStr) return [];
    return String(artistStr)
        .split(/[,&;/]|\b(?:feat\.?|ft\.?|featuring|with|vs\.?|pres\.?|presents)\b/i)
        .map(a => a.trim())
        .filter(a => a.length > 1);
}



const app = express();
// Detrás de Cloudflare Tunnel, req.ip sería siempre la IP local del túnel sin esto: hace que
// Express confíe en X-Forwarded-For para saber la IP real del visitante (usada en el
// limitador de intentos de login).
app.set('trust proxy', true);
// Origen restringido al dominio público una vez publicado (las peticiones del propio
// frontend servido por esta misma app son same-origin y no pasan por CORS en absoluto;
// esto solo bloquea que OTRA web use la cookie de sesión del visitante contra esta API).
const globalCors = cors({ origin: ['https://musicamix.staygandia.es', 'https://musicamix.majecruz.es'], credentials: true });
const REMOTE_CORS_ORIGINS = new Set([
    'https://assistant.staygandia.es',
    'http://portatil-omen:8123',
    'http://192.168.1.39:8123'
]);

function remoteCors(req, res, next) {
    const origin = req.headers.origin;
    if (origin && REMOTE_CORS_ORIGINS.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Remote-Token');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
}

app.use((req, res, next) => {
    if (req.path.startsWith('/api/remote/')) return remoteCors(req, res, next);
    return globalCors(req, res, next);
});
// Límite ampliado a 15mb: /api/covers/save recibe carátulas HD en base64 (el default de
// 100kb las rechaza con PayloadTooLargeError en cada intento de subida local).
app.use(express.json({ limit: '15mb' }));

// Captura segura de errores en parseo JSON de body-parser (evita que un body malformado devuelva 502/tumba la conexión)
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        console.warn('⚠️ [EXPRESS JSON PARSE] Cuerpo JSON malformado recibido en:', req.method, req.path);
        return res.status(400).json({ error: 'Cuerpo de petición JSON malformado o inválido' });
    }
    next(err);
});

app.post('/api/login', (req, res) => {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    if (isLoginRateLimited(ip)) {
        return res.status(429).json({ error: 'Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.' });
    }
    if (!APP_PASSWORD || !SESSION_SECRET) {
        return res.status(500).json({ error: 'Login no configurado en el servidor (falta APP_PASSWORD/SESSION_SECRET en .env)' });
    }
    const provided = Buffer.from(String((req.body && req.body.password) || ''));
    const expected = Buffer.from(APP_PASSWORD);
    const isValid = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
    if (!isValid) {
        registerLoginFailure(ip);
        return res.status(401).json({ error: 'Contraseña incorrecta' });
    }
    const expiresAt = Date.now() + SESSION_MAX_AGE_MS;
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie(SESSION_COOKIE_NAME, signSession(expiresAt), {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        maxAge: SESSION_MAX_AGE_MS
    });
    res.json({ success: true });
});

app.post('/api/logout', (req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME);
    res.json({ success: true });
});

// A partir de aquí, todo lo registrado más abajo (estáticos, /media-music, /media-videos
// y el resto de rutas /api/*) queda protegido por sesión (o, solo para archivos concretos
// de /media-music y /media-videos, por un token firmado de un solo uso: ver más abajo).
app.use((req, res, next) => {
    if (req.path === '/receiver.html' || req.path === '/login.html') return next();
    if (req.path.startsWith('/api/remote/')) {
        if (req.method === 'OPTIONS') return next();
        if (!isPublicHost(req)) return next();
        if (isValidRemoteToken(req)) return next();
        if (APP_PASSWORD && SESSION_SECRET && isAuthenticated(req)) return next();
        return res.status(401).json({ error: 'No autorizado' });
    }
    if (isAuthenticated(req) || isValidMediaTokenRequest(req)) return next();
    if (req.path.startsWith('/api/')) {
        return res.status(401).json({ error: 'No autenticado' });
    }
    res.redirect('/login.html');
});

// ==========================================================================
// 📡 Puente ligero de Control Remoto SSE/REST (kiosko tablet <-> PC MSI)
// ==========================================================================
const remoteSseClients = new Set();
const REMOTE_COMMAND_TTL_MS = 12000;
const REMOTE_ALLOWED_ACTIONS = new Set(['toggle', 'play', 'pause', 'next', 'prev', 'playlist', 'party', 'stop', 'volume', 'mute']);
let pendingRemoteCommands = [];
let remotePlayerState = {
    online: false,
    playing: false,
    autoplayBlocked: false,
    title: '',
    artist: '',
    playlist: '',
    mode: 'idle',
    coverUrl: null,
    volume: 0.85,
    muted: false,
    cinema: false,
    clientName: null,
    updatedAt: 0
};

function prunePendingRemoteCommands() {
    const now = Date.now();
    pendingRemoteCommands = pendingRemoteCommands.filter(c => c.expiresAt > now);
}

function signCoverUrlForRemote(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (trimmed.startsWith('/media-music/') || trimmed.startsWith('/media-videos/')) {
        if (!SESSION_SECRET) return null;
        let decodedPath;
        try { decodedPath = decodeURIComponent(trimmed.split('?')[0]); } catch (e) { return null; }
        const expiresAt = Date.now() + MEDIA_TOKEN_MAX_AGE_MS;
        const mtoken = signMediaToken(decodedPath, expiresAt);
        return `https://musicamix.staygandia.es${trimmed.split('?')[0]}?mtoken=${mtoken}&exp=${expiresAt}`;
    }
    return null;
}

function sendSseCommand(client, cmd) {
    try {
        client.res.write(`event: command\ndata: ${JSON.stringify(cmd)}\n\n`);
        return true;
    } catch (e) {
        return false;
    }
}

async function callMsiDashboard(endpoint, payload) {
    if (!MSI_DASHBOARD_URL || !MSI_DISPLAY_API_KEY) {
        return { ok: false, error: 'MSI_DASHBOARD_URL o MSI_DISPLAY_API_KEY no configurados' };
    }
    try {
        const res = await fetch(`${MSI_DASHBOARD_URL}${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Api-Key': MSI_DISPLAY_API_KEY
            },
            body: JSON.stringify(payload || {}),
            signal: AbortSignal.timeout(8000)
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

app.get('/api/remote/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const client = {
        id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}`,
        res,
        clientName: String(req.query.client || 'PC-MSI').slice(0, 40),
        connectedAt: Date.now(),
        pingTimer: null
    };

    remoteSseClients.add(client);
    remotePlayerState.online = true;
    remotePlayerState.clientName = client.clientName;
    remotePlayerState.updatedAt = Date.now();

    res.write(`: connected ${client.id}\n\n`);

    client.pingTimer = setInterval(() => {
        try {
            res.write(': ping\n\n');
        } catch (e) {
            clearInterval(client.pingTimer);
            remoteSseClients.delete(client);
        }
    }, 25000);

    // Despachar comandos encolados vigentes (TTL 12 s) al instante
    prunePendingRemoteCommands();
    if (pendingRemoteCommands.length > 0) {
        const toFlush = pendingRemoteCommands.splice(0, pendingRemoteCommands.length);
        for (const cmd of toFlush) {
            sendSseCommand(client, cmd);
        }
    }

    req.on('close', () => {
        if (client.pingTimer) clearInterval(client.pingTimer);
        remoteSseClients.delete(client);
        if (remoteSseClients.size === 0) {
            remotePlayerState.online = false;
            remotePlayerState.playing = false;
            remotePlayerState.updatedAt = Date.now();
        }
    });
});

app.post('/api/remote/state', (req, res) => {
    const b = req.body || {};
    remotePlayerState = {
        online: remoteSseClients.size > 0,
        playing: Boolean(b.playing),
        autoplayBlocked: Boolean(b.autoplayBlocked),
        title: typeof b.title === 'string' ? b.title.slice(0, 200) : remotePlayerState.title,
        artist: typeof b.artist === 'string' ? b.artist.slice(0, 200) : remotePlayerState.artist,
        playlist: typeof b.playlist === 'string' ? b.playlist.slice(0, 100) : remotePlayerState.playlist,
        mode: typeof b.mode === 'string' ? b.mode.slice(0, 40) : remotePlayerState.mode,
        coverUrl: b.coverUrl !== undefined ? (typeof b.coverUrl === 'string' ? b.coverUrl.slice(0, 500) : null) : remotePlayerState.coverUrl,
        volume: typeof b.volume === 'number' && !Number.isNaN(b.volume) ? Math.max(0, Math.min(1, b.volume)) : remotePlayerState.volume,
        muted: typeof b.muted === 'boolean' ? b.muted : remotePlayerState.muted,
        cinema: typeof b.cinema === 'boolean' ? b.cinema : remotePlayerState.cinema,
        clientName: typeof b.clientName === 'string' ? b.clientName.slice(0, 40) : (remotePlayerState.clientName || 'PC-MSI'),
        updatedAt: Date.now()
    };
    res.json({ ok: true, online: remotePlayerState.online });
});

app.get('/api/remote/status', (req, res) => {
    const online = remoteSseClients.size > 0;
    const playlists = cachedPlaylistsResponse ? Object.keys(cachedPlaylistsResponse) : [];
    res.json({
        online,
        connectedClients: remoteSseClients.size,
        playing: online ? remotePlayerState.playing : false,
        autoplayBlocked: online ? remotePlayerState.autoplayBlocked : false,
        title: online ? remotePlayerState.title : '',
        artist: online ? remotePlayerState.artist : '',
        playlist: online ? remotePlayerState.playlist : '',
        mode: online ? remotePlayerState.mode : 'idle',
        coverUrl: online ? signCoverUrlForRemote(remotePlayerState.coverUrl) : null,
        volume: remotePlayerState.volume,
        muted: remotePlayerState.muted,
        cinema: online ? remotePlayerState.cinema : false,
        clientName: online ? remotePlayerState.clientName : null,
        updatedAt: remotePlayerState.updatedAt,
        playlists
    });
});

app.post('/api/remote/command', async (req, res) => {
    const b = req.body || {};
    const action = String(b.action || '').trim().toLowerCase();
    if (!REMOTE_ALLOWED_ACTIONS.has(action)) {
        return res.status(400).json({ ok: false, error: 'Acción no válida', allowed: [...REMOTE_ALLOWED_ACTIONS] });
    }

    const wantsCinema = Boolean(b.cinema || b.cine);
    const cmd = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        action,
        value: b.value !== undefined ? b.value : null,
        cine: wantsCinema,
        cinema: wantsCinema,
        createdAt: Date.now(),
        expiresAt: Date.now() + REMOTE_COMMAND_TTL_MS
    };

    if (action === 'stop') {
        pendingRemoteCommands = [];
        for (const client of remoteSseClients) {
            sendSseCommand(client, cmd);
        }
        remotePlayerState.playing = false;
        remotePlayerState.autoplayBlocked = false;
        const stopResult = await callMsiDashboard('/api/musica/stop', {});
        return res.json({ ok: true, action: 'stop', msiStop: stopResult });
    }

    if (remoteSseClients.size > 0) {
        let sent = 0;
        for (const client of remoteSseClients) {
            if (sendSseCommand(client, cmd)) sent++;
        }
        return res.json({ ok: true, dispatched: true, clients: sent, action });
    }

    if (action === 'play' || action === 'playlist' || action === 'party') {
        const launchPayload = {
            playlist: action === 'playlist' ? String(b.value || '') : (action === 'party' ? 'Modo Fiesta' : ''),
            cine: wantsCinema
        };
        const launchResult = await callMsiDashboard('/api/musica/launch', launchPayload);
        cmd.fromLaunch = Boolean(launchResult.ok && launchResult.data && launchResult.data.launched);
        prunePendingRemoteCommands();
        pendingRemoteCommands.push(cmd);
        return res.json({
            ok: true,
            dispatched: false,
            wakingMsi: true,
            queued: true,
            action,
            msiLaunch: launchResult
        });
    }

    return res.status(409).json({
        ok: false,
        error: 'No hay ningún cliente MusicaMix conectado',
        online: false
    });
});

// El frontend la consulta al arrancar para saber si debe ocultar las funciones de edición
// (subtítulos, audio, carátulas, radar de emisoras, re-análisis IA) del acceso público.
app.get('/api/session-info', (req, res) => {
    const isMobile = isMobileClient(req);
    res.json({ 
        publicMode: isPublicHost(req) && isMobile,
        isMobile,
        isPublicHost: isPublicHost(req)
    });
});

// Genera una URL firmada de corta duración para UN archivo concreto de /media-music o
// /media-videos, pensada para "Transmitir": el Chromecast la usa para descargar el audio
// directamente sin necesitar la cookie de sesión del navegador que lo pidió.
app.get('/api/media-token', (req, res) => {
    const relPath = req.query.path;
    if (!relPath || typeof relPath !== 'string' || !(relPath.startsWith('/media-music/') || relPath.startsWith('/media-videos/'))) {
        return res.status(400).json({ error: 'path inválido' });
    }
    if (!SESSION_SECRET) {
        return res.status(500).json({ error: 'No configurado' });
    }
    const expiresAt = Date.now() + MEDIA_TOKEN_MAX_AGE_MS;
    const mtoken = signMediaToken(relPath, expiresAt);
    res.json({ url: `${relPath}?mtoken=${mtoken}&exp=${expiresAt}` });
});

app.use(express.static(path.join(__dirname, 'public')));

// Rutas compatibles tanto en local OMEN (D:\ en Windows o /mnt/d en Linux) como remoto MSI (red Tailscale)
const CANDIDATE_CACHE_PATHS = [
    "D:\\Docker\\media-server\\spotdl-sync\\cache\\tracks_cache.json",
    "/mnt/d/Docker/media-server/spotdl-sync/cache/tracks_cache.json",
    "\\\\100.95.0.24\\omen D\\Docker\\media-server\\spotdl-sync\\cache\\tracks_cache.json"
];
const OMEN_CACHE_PATH = CANDIDATE_CACHE_PATHS.find(p => fs.existsSync(p)) || CANDIDATE_CACHE_PATHS[0];

const CANDIDATE_MUSIC_DIRS = [
    "D:\\media-library\\music",
    "/mnt/d/media-library/music",
    "\\\\100.95.0.24\\omen D\\media-library\\music"
];
const OMEN_MUSIC_DIR = CANDIDATE_MUSIC_DIRS.find(p => fs.existsSync(p)) || CANDIDATE_MUSIC_DIRS[0];

if (fs.existsSync(OMEN_MUSIC_DIR)) {
    app.use('/media-music', (req, res, next) => {
        res.header('Access-Control-Allow-Origin', '*');
        res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
        if (req.method === 'OPTIONS') return res.sendStatus(200);
        next();
    }, express.static(OMEN_MUSIC_DIR, {
        maxAge: '7d',
        setHeaders: (res) => {
            res.set('Access-Control-Allow-Origin', '*');
            res.set('Accept-Ranges', 'bytes');
            res.set('Cache-Control', 'public, max-age=604800, immutable');
        }
    }));
}

let cachedAudioMap = new Map();
let cachedAudioByTitleMap = new Map();
let lastAudioScanTime = 0;

let cachedPlaylistsResponse = null;
let lastPlaylistsResponseTime = 0;
let isRecomputingPlaylists = false;

function invalidatePlaylistsCache() {
    lastPlaylistsResponseTime = 0;
    if (!isRecomputingPlaylists) {
        isRecomputingPlaylists = true;
        setImmediate(() => {
            try {
                computePlaylistsResponse();
            } catch(e) {
                console.error("Error recomputando playlists en background:", e.message);
            } finally {
                isRecomputingPlaylists = false;
            }
        });
    }
}

function invalidateAudioCache() {
    lastAudioScanTime = 0;
    cachedAudioMap.clear();
    cachedAudioByTitleMap.clear();
    invalidatePlaylistsCache();
}

function scanAudioFiles(force = false) {
    const now = Date.now();
    if (!force && cachedAudioMap.size > 0 && (now - lastAudioScanTime < 300000)) { // 5 minutos de caché
        return cachedAudioMap;
    }

    const audioMap = new Map();
    const titleMap = new Map();
    if (!fs.existsSync(OMEN_MUSIC_DIR)) return audioMap;

    try {
        const folders = fs.readdirSync(OMEN_MUSIC_DIR, { withFileTypes: true });
        folders.sort((a, b) => (/roberto/i.test(b.name) ? 1 : 0) - (/roberto/i.test(a.name) ? 1 : 0));
        for (const folder of folders) {
            if (!folder.isDirectory()) continue;
            const category = folder.name;
            const folderPath = path.join(OMEN_MUSIC_DIR, category);
            const files = fs.readdirSync(folderPath);

            for (const file of files) {
                const ext = path.extname(file).toLowerCase();
                if (ext === '.mp3' || ext === '.m4a' || ext === '.flac' || ext === '.ogg') {
                    const rawName = path.basename(file, ext);
                    const baseName = rawName.toLowerCase().replace(/[^a-z0-9]/g, '');
                    const entry = {
                        category,
                        fileName: file,
                        sizeBytes: 0,
                        isTruncated: false,
                        relUrl: `/media-music/${encodeURIComponent(category)}/${encodeURIComponent(file)}`
                    };
                    audioMap.set(baseName, entry);
                    if (rawName.includes(' - ')) {
                        const parts = rawName.split(' - ');
                        const tClean = cleanTrackTitle(parts.slice(1).join(' - ')).toLowerCase().replace(/[^a-z0-9]/g, '');
                        if (tClean && tClean.length >= 4 && !titleMap.has(tClean)) {
                            titleMap.set(tClean, entry);
                        }
                    }
                }
            }
        }
        cachedAudioMap = audioMap;
        cachedAudioByTitleMap = titleMap;
        lastAudioScanTime = now;
    } catch(e) {
        console.error("Error escaneando archivos de audio:", e.message);
    }
    return cachedAudioMap;
}

const CANDIDATE_VIDEO_DIRS = [
    "D:\\media-library\\music-videos",
    "/mnt/d/media-library/music-videos",
    "\\\\100.95.0.24\\omen D\\media-library\\music-videos"
];
const OMEN_VIDEOS_DIR = CANDIDATE_VIDEO_DIRS.find(p => fs.existsSync(p)) || CANDIDATE_VIDEO_DIRS[0];

// Servir la carpeta de videoclips de OMEN como estática si está disponible
if (fs.existsSync(OMEN_VIDEOS_DIR)) {
    app.use('/media-videos', (req, res, next) => {
        res.header('Access-Control-Allow-Origin', '*');
        res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
        if (req.method === 'OPTIONS') return res.sendStatus(200);
        next();
    }, express.static(OMEN_VIDEOS_DIR, {
        maxAge: '7d',
        setHeaders: (res) => {
            res.set('Access-Control-Allow-Origin', '*');
            res.set('Accept-Ranges', 'bytes');
            res.set('Cache-Control', 'public, max-age=604800, immutable');
        }
    }));
}

// Función auxiliar para escanear archivos de vídeo y letras

let cachedLocalVideoMap = new Map();
let cachedVideoByTitleMap = new Map();
let lastVideoScanTime = 0;

function getCachedVideoFiles() {
    const now = Date.now();
    if (cachedLocalVideoMap.size === 0 || (now - lastVideoScanTime > 300000)) { // 5 minutos de caché
        cachedLocalVideoMap = scanAudioFilesAndVideos();
        lastVideoScanTime = now;
    }
    return cachedLocalVideoMap;
}

function scanAudioFilesAndVideos() {
    const videoFilesMap = new Map();
    const videoTitleMap = new Map();
    if (!fs.existsSync(OMEN_VIDEOS_DIR)) return videoFilesMap;

    try {
        const folders = fs.readdirSync(OMEN_VIDEOS_DIR, { withFileTypes: true });
        folders.sort((a, b) => (/roberto/i.test(b.name) ? 1 : 0) - (/roberto/i.test(a.name) ? 1 : 0));
        for (const folder of folders) {
            if (!folder.isDirectory()) continue;
            const category = folder.name;
            const folderPath = path.join(OMEN_VIDEOS_DIR, category);
            const files = fs.readdirSync(folderPath);

            for (const file of files) {
                const ext = path.extname(file).toLowerCase();
                const rawName = path.basename(file, ext);
                const baseName = rawName.toLowerCase().replace(/[^a-z0-9]/g, '');
                
                if (!videoFilesMap.has(baseName)) {
                    videoFilesMap.set(baseName, { category, mp4: null, srt: null, lrc: null, rawName: file });
                }
                const entry = videoFilesMap.get(baseName);
                if (ext === '.mp4') entry.mp4 = path.join(category, file);
                if (ext === '.srt') entry.srt = path.join(category, file);
                if (ext === '.lrc') entry.lrc = path.join(category, file);

                if (rawName.includes(' - ')) {
                    const parts = rawName.split(' - ');
                    const tClean = cleanTrackTitle(parts.slice(1).join(' - ')).toLowerCase().replace(/[^a-z0-9]/g, '');
                    if (tClean && tClean.length >= 4 && !videoTitleMap.has(tClean)) {
                        videoTitleMap.set(tClean, entry);
                    }
                }
            }
        }
        cachedLocalVideoMap = videoFilesMap;
        cachedVideoByTitleMap = videoTitleMap;
    } catch (e) {
        console.error("Error escaneando carpeta de videoclips:", e.message);
    }
    return videoFilesMap;
}

// scanVideoFiles: alias de getCachedVideoFiles — reutiliza caché en memoria (elimina código duplicado)
function scanVideoFiles() {
    return getCachedVideoFiles();
}

function enrichMissingPlaylistsFromDisk(playlistsData) {
    if (!fs.existsSync(OMEN_MUSIC_DIR)) return playlistsData;

    const targetPlaylists = [
        { key: 'Música viejuna', files: ['Música viejuna Roberto.m3u', 'Música viejuna.m3u'], dir: 'Música viejuna' },
        { key: 'Siglo XXI', files: ['Siglo XXI Roberto.m3u', 'Siglo XXI.m3u'], dir: 'Siglo XXI' },
        { key: 'Dance', files: ['Dance.m3u'], dir: 'Dance' },
        { key: 'Española', files: ['Española.m3u', 'Espanola.m3u'], dir: 'Española' },
        { key: 'Música latina', files: ['Música latina.m3u', 'Musica latina.m3u'], dir: 'Música latina' }
    ];

    for (const target of targetPlaylists) {
        const hasExisting = Object.keys(playlistsData).some(k => {
            const norm = normalizePlaylistKey(k);
            return norm === target.key && Array.isArray(playlistsData[k]) && playlistsData[k].length > 0;
        });
        if (hasExisting) continue;

        let loadedTracks = [];
        for (const m3uName of target.files) {
            const m3uPath = path.join(OMEN_MUSIC_DIR, m3uName);
            if (fs.existsSync(m3uPath)) {
                try {
                    const lines = fs.readFileSync(m3uPath, 'utf8').split(/\r?\n/);
                    for (let line of lines) {
                        line = line.trim();
                        if (!line || line.startsWith('#')) continue;
                        const base = path.basename(line, path.extname(line));
                        const dashIdx = base.indexOf(' - ');
                        if (dashIdx !== -1) {
                            const artist = base.slice(0, dashIdx).trim();
                            const title = base.slice(dashIdx + 3).trim();
                            if (artist && title) loadedTracks.push([artist, title]);
                        }
                    }
                    if (loadedTracks.length > 0) break;
                } catch(e) {
                    console.error(`Error leyendo ${m3uName}:`, e.message);
                }
            }
        }

        if (loadedTracks.length === 0) {
            const folderCandidates = [
                path.join(OMEN_MUSIC_DIR, target.dir + ' Roberto'),
                path.join(OMEN_MUSIC_DIR, target.dir)
            ];
            for (const fPath of folderCandidates) {
                if (fs.existsSync(fPath)) {
                    try {
                        const files = fs.readdirSync(fPath);
                        for (const file of files) {
                            const ext = path.extname(file).toLowerCase();
                            if (['.mp3', '.m4a', '.flac', '.wav', '.ogg'].includes(ext)) {
                                const base = path.basename(file, ext);
                                const dashIdx = base.indexOf(' - ');
                                if (dashIdx !== -1) {
                                    const artist = base.slice(0, dashIdx).trim();
                                    const title = base.slice(dashIdx + 3).trim();
                                    if (artist && title) loadedTracks.push([artist, title]);
                                }
                            }
                        }
                        if (loadedTracks.length > 0) break;
                    } catch(e) {}
                }
            }
        }

        if (loadedTracks.length > 0) {
            playlistsData[target.key] = loadedTracks;
            console.log(`📂 [FALLBACK DISCO] Lista '${target.key}' completada desde librería (${loadedTracks.length} canciones)`);
        }
    }

    return playlistsData;
}

// Gestión del registro dedicado de canciones añadidas manualmente (sin Spotify)
// Evita que reaparezcan MP3 antiguos que fueron eliminados de Spotify en el pasado.
let cachedManualTracks = null;

function loadManualTracks() {
    if (cachedManualTracks) return cachedManualTracks;
    cachedManualTracks = {};
    if (fs.existsSync(MANUAL_TRACKS_FILE)) {
        try {
            const parsed = safeJsonParse(fs.readFileSync(MANUAL_TRACKS_FILE, 'utf8'), {});
            cachedManualTracks = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch(e) {
            console.error('Error leyendo manual_tracks.json:', e.message);
        }
    }
    return cachedManualTracks;
}

function saveManualTracks() {
    try {
        const dataStr = JSON.stringify(cachedManualTracks || {}, null, 2);
        safeAtomicWriteSync(MANUAL_TRACKS_FILE, dataStr);
        if (!IS_RUNNING_ON_OMEN) {
            try {
                if (fs.existsSync(path.dirname(OMEN_MANUAL_TRACKS_FILE))) {
                    fs.writeFile(OMEN_MANUAL_TRACKS_FILE, dataStr, 'utf8', () => {});
                }
            } catch(e) {}
        }
    } catch(e) {
        console.error('Error guardando manual_tracks.json:', e.message);
    }
}

function registerManualTrack(playlistName, artist, title) {
    const normPlaylist = normalizePlaylistKey(playlistName || 'Música viejuna');
    const store = loadManualTracks();
    if (!Array.isArray(store[normPlaylist])) store[normPlaylist] = [];

    const stripNorm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const keyNew = `${stripNorm(artist)}_${stripNorm(cleanTrackTitle(title))}`;
    const alreadyExists = store[normPlaylist].some(it => {
        const a = Array.isArray(it) ? it[0] : it.artist;
        const t = Array.isArray(it) ? it[1] : it.title;
        return `${stripNorm(a)}_${stripNorm(cleanTrackTitle(t))}` === keyNew;
    });

    if (!alreadyExists) {
        store[normPlaylist].push({ artist, title, addedAt: new Date().toISOString() });
        saveManualTracks();
    }
}

// Fusiona únicamente las canciones registradas explícitamente en manual_tracks.json
function mergeManualTracksIntoPlaylists(playlistsData) {
    const manualStore = loadManualTracks();
    const stripNorm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

    for (const [rawPl, manualItems] of Object.entries(manualStore)) {
        if (!Array.isArray(manualItems) || manualItems.length === 0) continue;
        const targetKey = normalizePlaylistKey(rawPl);

        let activeKey = Object.keys(playlistsData).find(k => {
            const norm = normalizePlaylistKey(k);
            if (norm !== targetKey) return false;
            if (targetKey === 'Música viejuna' && Object.keys(playlistsData).some(ok => /viejuna.*roberto/i.test(ok))) {
                return /viejuna.*roberto/i.test(k);
            }
            if (targetKey === 'Siglo XXI' && Object.keys(playlistsData).some(ok => /siglo.*xxi.*roberto/i.test(ok))) {
                return /siglo.*xxi.*roberto/i.test(k);
            }
            return true;
        });

        if (!activeKey) {
            activeKey = targetKey;
            playlistsData[activeKey] = [];
        }

        const existingList = playlistsData[activeKey];
        if (!Array.isArray(existingList)) continue;

        const existingSet = new Set();
        for (const item of existingList) {
            let a = Array.isArray(item) ? item[0] : item.artist;
            let t = Array.isArray(item) ? item[1] : item.title;
            const ov = titleOverrides[titleOverrideKey(a, t)];
            if (ov) { a = ov.artist; t = ov.title; }
            existingSet.add(`${stripNorm(a)}_${stripNorm(cleanTrackTitle(t))}`);
        }

        let addedCount = 0;
        for (const m of manualItems) {
            const a = Array.isArray(m) ? m[0] : m.artist;
            const t = Array.isArray(m) ? m[1] : m.title;
            if (!a || !t) continue;
            const k = `${stripNorm(a)}_${stripNorm(cleanTrackTitle(t))}`;
            if (existingSet.has(k)) continue;
            existingSet.add(k);
            existingList.push([a, t]);
            addedCount++;
        }

        if (addedCount > 0) {
            console.log(`➕ [MANUAL TRACKS] +${addedCount} pistas manuales fusionadas en '${targetKey}'`);
        }
    }

    return playlistsData;
}

// Generador síncrono/optimizado de datos de playlists (enriquecimiento O(1))
function computePlaylistsResponse() {

    let playlistsData = {};

    if (fs.existsSync(OMEN_CACHE_PATH)) {
        try {
            playlistsData = JSON.parse(fs.readFileSync(OMEN_CACHE_PATH, 'utf8'));
        } catch (e) {
            console.error("Error leyendo tracks_cache.json de OMEN:", e.message);
        }
    }

    // Completar cualquier lista faltante o vacía directamente desde los .m3u y carpetas del disco
    playlistsData = enrichMissingPlaylistsFromDisk(playlistsData);
    // Fusionar únicamente las canciones añadidas manualmente desde la app (manual_tracks.json)
    playlistsData = mergeManualTracksIntoPlaylists(playlistsData);

    // Datos por defecto/backup si no se puede leer el caché remoto
    if (Object.keys(playlistsData).length === 0) {
        playlistsData = {
            "Música viejuna": [
                ["Michael Jackson", "Beat It"],
                ["The Corrs", "Runaway"],
                ["The Connells", "74-75"],
                ["Simple Minds", "Don't You (Forget About Me)"],
                ["Roxette", "The Look"]
            ],
            "Siglo XXI": [
                ["Coldplay", "Yellow"],
                ["The Killers", "Mr. Brightside"],
                ["OneRepublic", "Counting Stars"],
                ["Twenty One Pilots", "Stressed Out"],
                ["Gotye, Kimbra", "Somebody That I Used To Know"]
            ],
            "Dance": [
                ["Gala", "Freed from Desire"],
                ["Corona", "The Rhythm of the Night"],
                ["Gigi D'Agostino", "L'Amour Toujours"],
                ["Alice Deejay", "Better Off Alone"]
            ],
            "Española": [
                ["Fito & Fitipaldis", "Soldadito Marinero"],
                ["El Canto del Loco", "Zapatillas"],
                ["Amaral", "Sin Ti No Soy Nada"],
                ["La Oreja de Van Gogh", "Rosas"]
            ],
            "Música latina": [
                ["Juanes", "La Camisa Negra"],
                ["Shakira", "Whenever, Wherever"],
                ["Maná", "Clavado En Un Bar"],
                ["Carlos Vives", "La Gota Fría"]
            ]
        };
    }

    const videoMap = getCachedVideoFiles();
    const audioMap = scanAudioFiles();
    const iconicAlbumDates = {
        "appetite for destruction": {
                "year": "1987",
                "date": "1987-07-21"
        },
        "use your illusion i": {
                "year": "1991",
                "date": "1991-09-17"
        },
        "use your illusion ii": {
                "year": "1991",
                "date": "1991-09-17"
        },
        "united": {
                "year": "1967",
                "date": "1967-04-20"
        },
        "thriller": {
                "year": "1982",
                "date": "1982-11-30"
        },
        "bad": {
                "year": "1987",
                "date": "1987-08-31"
        },
        "joyride": {
                "year": "1991",
                "date": "1991-03-28"
        },
        "look sharp!": {
                "year": "1988",
                "date": "1988-10-21"
        },
        "toto iv": {
                "year": "1982",
                "date": "1982-04-08"
        },
        "hybrid theory": {
                "year": "2000",
                "date": "2000-10-24"
        },
        "meteora": {
                "year": "2003",
                "date": "2003-03-25"
        },
        "night visions": {
                "year": "2012",
                "date": "2012-09-04"
        },
        "smoke + mirrors": {
                "year": "2015",
                "date": "2015-02-17"
        },
        "evolve": {
                "year": "2017",
                "date": "2017-06-23"
        },
        "a night at the opera": {
                "year": "1975",
                "date": "1975-10-31"
        },
        "native": {
                "year": "2013",
                "date": "2013-03-22"
        },
        "hopes and fears": {
                "year": "2004",
                "date": "2004-05-10"
        },
        "american idiot": {
                "year": "2004",
                "date": "2004-09-21"
        },
        "viva la vida": {
                "year": "2008",
                "date": "2008-06-12"
        },
        "parachutes": {
                "year": "2000",
                "date": "2000-07-10"
        },
        "a rush of blood to the head": {
                "year": "2002",
                "date": "2002-08-26"
        },
        "ghost stories": {
                "year": "2014",
                "date": "2014-05-16"
        }
};

    // Enriquecer cada canción con el estado del videoclip, letras y DEDUPLICACIÓN
    const response = {};
    const plKeys = Object.keys(playlistsData);
    const hasViejunaRoberto = plKeys.some(k => /viejuna.*roberto/i.test(k));
    const hasSigloRoberto = plKeys.some(k => /siglo.*xxi.*roberto/i.test(k));

    let catalogNeedsEnrichment = false;
    for (const [rawListName, rawTracks] of Object.entries(playlistsData)) {
        if (hasViejunaRoberto && /^música viejuna$/i.test(rawListName.trim())) continue;
        if (hasSigloRoberto && /^siglo xxi$/i.test(rawListName.trim())) continue;
        const listName = normalizePlaylistKey(rawListName);
        const seenKeys = new Set();
        const enrichedTracks = [];

        for (const item of rawTracks) {
            let artist = Array.isArray(item) ? item[0] : item.artist;
            let title = Array.isArray(item) ? item[1] : item.title;
            const override = titleOverrides[titleOverrideKey(artist, title)];
            if (override) {
                artist = override.artist;
                title = override.title;
            }
            const cleanTitle = cleanTrackTitle(title);
            
            // Deduplication by normalized artist and clean title
            const normArt = (artist || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const normTit = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
            const dedupKey = `${normArt}_${normTit}`;
            if (seenKeys.has(dedupKey)) {
                continue; // Skip duplicated song in playlist
            }
            seenKeys.add(dedupKey);

            const cleanKey = `${artist} - ${title}`.toLowerCase().replace(/[^a-z0-9]/g, '');
            const cleanKey2 = `${artist} ${cleanTitle}`.toLowerCase().replace(/[^a-z0-9]/g, '');
            let audioInfo = audioMap.get(cleanKey) || audioMap.get(cleanKey2);
            
            // ⚡ Búsqueda O(1) de audio en índice de memoria
            if (!audioInfo) {
                const titleKey = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
                if (titleKey.length >= 4) {
                    audioInfo = cachedAudioByTitleMap.get(titleKey);
                }
            }

            // ⚡ Búsqueda O(1) de vídeo en índice de memoria
            let videoInfo = videoMap.get(cleanKey) || videoMap.get(cleanKey2);
            if (!videoInfo) {
                const titleKey = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
                if (titleKey.length >= 4) {
                    videoInfo = cachedVideoByTitleMap.get(titleKey);
                }
            }

            // Buscar videoclip en catálogo de Jellyfin
            const jellyVideo = jellyfinVideosLookup.get(cleanTrackKey(`${artist} ${cleanTitle}`)) || 
                               jellyfinVideosLookup.get(cleanTrackKey(cleanTitle)) || 
                               jellyfinVideosLookup.get(cleanTrackKey(`${artist} - ${title}`)) || null;

            let audioUrl = audioInfo ? audioInfo.relUrl : (videoInfo && videoInfo.mp4 ? `/media-videos/${encodeURI(videoInfo.mp4.replace(/\\/g, '/'))}` : null);

            const meta = getTrackMetadata(artist, title);
            const analysis = findAnalysisForTrack(artist, title);
            if (!meta || !meta.coverUrl || meta.album === 'Álbum Desconocido' || meta.year === '2000' || !analysis) {
                catalogNeedsEnrichment = true;
            }

            let releaseYear = meta.releaseYear || meta.year || '2000';
            let releaseDate = meta.releaseDate || meta.date || `${releaseYear}-01-01`;

            // Check iconic album dates
            const normAlbum = (meta.album || '').toLowerCase().trim();
            if (iconicAlbumDates[normAlbum]) {
                releaseYear = iconicAlbumDates[normAlbum].year;
                releaseDate = iconicAlbumDates[normAlbum].date;
            }

            // Regla de coherencia estructural por tipo de Playlist (cero contaminación cruzada)
            const yrNum = parseInt(releaseYear, 10) || 0;
            if (/siglo\s*xxi/i.test(listName)) {
                // Siglo XXI: La música es por definición del año 2000 en adelante
                if (yrNum > 0 && yrNum < 2000) {
                    if (meta.year && parseInt(meta.year, 10) >= 2000) {
                        releaseYear = meta.year;
                        releaseDate = meta.date || `${releaseYear}-01-01`;
                    } else {
                        releaseYear = '2000';
                        releaseDate = '2000-01-01';
                    }
                }
            } else if (/viejuna/i.test(listName)) {
                // Música viejuna: Clásicos históricos (hasta el año 2000)
                if (yrNum > 2000) {
                    if (analysis && analysis.year && parseInt(analysis.year, 10) <= 2000) {
                        releaseYear = analysis.year;
                        releaseDate = `${analysis.year}-01-01`;
                    }
                }
            }

            // Ensure releaseDate year matches releaseYear
            if (releaseDate && releaseYear) {
                const dYear = releaseDate.split('-')[0];
                if (dYear !== releaseYear) {
                    const parts = releaseDate.split('-');
                    releaseDate = `${releaseYear}-${parts[1] || '01'}-${parts[2] || '01'}`;
                }
            }

            const finalTitle = cleanDisplayTitle(override ? cleanTitle : (meta.displayTitle || cleanTitle), artist);

            enrichedTracks.push({
                artist: artist,
                title: finalTitle,
                rawTitle: title,
                playlistName: listName,
                album: (/dance/i.test(listName)) ? (meta.album || 'Álbum Desconocido') : cleanAlbumTitle(meta.album),
                coverUrl: meta.coverUrl || null,
                releaseDate: releaseDate,
                releaseYear: releaseYear,
                durationMs: meta.durationMs || 210000,
                durationFmt: meta.durationFmt || '03:30',
                hasVideo: !!(videoInfo && videoInfo.mp4),
                hasLyrics: !!(cachedLyricsDb[`${artist} - ${title}`] || cachedLyricsDb[`${artist} - ${cleanTitle}`] || cachedLyricsDb[cleanTitle] || (videoInfo && (videoInfo.srt || videoInfo.lrc))),
                videoPath: videoInfo && videoInfo.mp4 ? `/media-videos/${videoInfo.mp4.replace(/\\/g, '/')}` : null,
                srtPath: videoInfo && videoInfo.srt ? `/media-videos/${videoInfo.srt.replace(/\\/g, '/')}` : null,
                lrcPath: videoInfo && videoInfo.lrc ? `/media-videos/${videoInfo.lrc.replace(/\\/g, '/')}` : null,
                hasAnalysis: !!analysis,
                hasAudio: !!audioUrl,
                audioUrl: audioUrl
            });
        }

        if (!response[listName]) { response[listName] = []; } response[listName] = response[listName].concat(enrichedTracks);
    }

    if (catalogNeedsEnrichment && !isEnrichingCatalog) {
        setImmediate(() => {
            autoEnrichCatalogInBackground().catch(e => console.error("Error en autoEnrichCatalogInBackground:", e.message));
        });
    }

    cachedPlaylistsResponse = response;
    lastPlaylistsResponseTime = Date.now();
    return response;
}

// Endpoint no bloqueante Stale-While-Revalidate para /api/playlists
app.get('/api/playlists', (req, res) => {
    const now = Date.now();
    if (cachedPlaylistsResponse) {
        res.json(cachedPlaylistsResponse);
        if (now - lastPlaylistsResponseTime > 300000 && !isRecomputingPlaylists) {
            isRecomputingPlaylists = true;
            setImmediate(() => {
                try {
                    computePlaylistsResponse();
                } catch(e) {
                    console.error("Error recomputando playlists en background:", e.message);
                } finally {
                    isRecomputingPlaylists = false;
                }
            });
        }
        return;
    }

    try {
        const response = computePlaylistsResponse();
        res.json(response);
    } catch(err) {
        console.error("Error generando playlists:", err);
        res.status(500).json({ error: "Error interno generando playlists" });
    }
});

// Helper para parsear archivos .srt o .lrc a array de objetos { time, text }
function parseLyricsFile(filePath) {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    const result = [];

    const srtRegex = /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/;
    const lrcRegex = /\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)/;

    let currentTime = null;
    for (let line of lines) {
        line = line.trim();
        if (!line) continue;

        const srtMatch = line.match(srtRegex);
        if (srtMatch) {
            const h = parseInt(srtMatch[1], 10);
            const m = parseInt(srtMatch[2], 10);
            const s = parseInt(srtMatch[3], 10);
            currentTime = `${String(h * 60 + m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            continue;
        }

        const lrcMatch = line.match(lrcRegex);
        if (lrcMatch) {
            const m = lrcMatch[1];
            const s = lrcMatch[2];
            const text = lrcMatch[4].trim();
            if (text) {
                result.push({ time: `${m}:${s}`, text });
            }
            continue;
        }

        if (currentTime && !/^\d+$/.test(line)) {
            result.push({ time: currentTime, text: line });
            currentTime = null;
        }
    }

    return result.length > 0 ? result : [{ time: '00:00', text: content }];
}

function findAnalysisForTrack(artist, title) {
    if (!cachedAnalyses || Object.keys(cachedAnalyses).length === 0) {
        loadAnalysesDb();
    }
    const cleanT = cleanTrackTitle(title);
    const key1 = `${artist} - ${title}`;
    if (cachedAnalyses[key1]) return cachedAnalyses[key1];

    const key2 = `${artist} - ${cleanT}`;
    if (cachedAnalyses[key2]) return cachedAnalyses[key2];

    // Normalized search O(1) instantáneo
    const normTarget = `${artist}${cleanT}`.toLowerCase().replace(/[^a-z0-9]/g, '');
    const fastMatch = fastAnalysesMap.get(normTarget);
    if (fastMatch) return fastMatch;

    return null;
}



// API: Obtener detalle completo de una canción (Créditos, Letras, Análisis Sónico Profundo)

// ==========================================================================
// 🎬 Jellyfin Music Videos Integration (OMEN :8096)
// ==========================================================================
const JELLYFIN_HOST = process.env.JELLYFIN_HOST || (IS_RUNNING_ON_OMEN ? 'http://127.0.0.1:8096' : 'http://100.95.0.24:8096');
const JELLYFIN_TOKEN = process.env.JELLYFIN_TOKEN || '';
const JELLYFIN_USER_ID = process.env.JELLYFIN_USER_ID || '9f5ea2fca2c7415ba5a030c05821e9f9';

let cachedJellyfinVideos = [];
let jellyfinVideosLookup = new Map();

async function fetchJellyfinVideos() {
    try {
        const url = `${JELLYFIN_HOST}/Users/${JELLYFIN_USER_ID}/Items?IncludeItemTypes=MusicVideo,Video&Recursive=true`;
        const res = await fetch(url, {
            headers: { 'X-Emby-Token': JELLYFIN_TOKEN },
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) {
            console.warn(`Jellyfin API respondió con status ${res.status}`);
            return cachedJellyfinVideos;
        }
        const data = await res.json();
        const items = data.Items || [];
        
        cachedJellyfinVideos = items.map(item => {
            const rawName = item.Name || '';
            let parsedArtist = '';
            let parsedTitle = rawName;
            
            if (rawName.includes(' - ')) {
                const parts = rawName.split(' - ');
                parsedArtist = parts[0].trim();
                parsedTitle = parts.slice(1).join(' - ').trim();
            }

            const streamUrl = `${JELLYFIN_HOST}/Videos/${item.Id}/stream?static=true&api_key=${JELLYFIN_TOKEN}`;
            const thumbUrl = `${JELLYFIN_HOST}/Items/${item.Id}/Images/Primary?fillWidth=480&fillHeight=270&quality=90`;
            const webClientUrl = `${JELLYFIN_HOST}/web/index.html#!/details?id=${item.Id}&serverId=${item.ServerId}`;

            return {
                id: item.Id,
                name: rawName,
                artist: parsedArtist || 'Varios Artistas',
                title: parsedTitle,
                year: item.ProductionYear || null,
                container: item.Container,
                runTimeTicks: item.RunTimeTicks,
                durationSec: item.RunTimeTicks ? Math.round(item.RunTimeTicks / 10000000) : 0,
                streamUrl: streamUrl,
                thumbUrl: thumbUrl,
                webClientUrl: webClientUrl
            };
        });

        // Construir mapa de búsqueda rápida normalizada
        jellyfinVideosLookup.clear();
        cachedJellyfinVideos.forEach(v => {
            const normName = cleanTrackKey(v.name);
            const normTitle = cleanTrackKey(v.title);
            const normArtTit = cleanTrackKey(`${v.artist} ${v.title}`);
            
            jellyfinVideosLookup.set(normName, v);
            jellyfinVideosLookup.set(normTitle, v);
            jellyfinVideosLookup.set(normArtTit, v);
        });

        console.log(`✅ Jellyfin: ${cachedJellyfinVideos.length} videoclips cargados y sincronizados correctamente.`);
        return cachedJellyfinVideos;
    } catch(e) {
        console.warn('No se pudo conectar a Jellyfin en OMEN:', e.message);
        return cachedJellyfinVideos;
    }
}

// Cargar videoclips en el arranque
fetchJellyfinVideos();

// Endpoint: Obtener catálogo completo de videoclips de Jellyfin
app.get('/api/jellyfin/videos', async (req, res) => {
    if (cachedJellyfinVideos.length === 0) {
        await fetchJellyfinVideos();
    }
    res.json({
        total: cachedJellyfinVideos.length,
        server: JELLYFIN_HOST,
        videos: cachedJellyfinVideos
    });
});

// Endpoint: Refrescar catálogo en caliente
app.post('/api/jellyfin/refresh', blockInPublicMode, async (req, res) => {
    try {
        await fetch(`${JELLYFIN_HOST}/Library/Refresh`, {
            method: 'POST',
            headers: { 'X-Emby-Token': JELLYFIN_TOKEN },
            signal: AbortSignal.timeout(5000)
        }).catch(() => {});
        
        // También disparar sincronización de spotdl-sync en OMEN para descargar nuevos temas de Spotify
        if (DOCKER_API_KEY) {
            try {
                const omenDashboardHost = IS_RUNNING_ON_OMEN ? 'http://127.0.0.1:4000' : 'http://100.95.0.24:4000';
                const dockerRes = await fetch(`${omenDashboardHost}/api/docker/restart`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Api-Key': DOCKER_API_KEY
                    },
                    body: JSON.stringify({ name: 'spotdl-sync' }),
                    signal: AbortSignal.timeout(3000)
                });
                if (!dockerRes.ok) {
                    console.warn(`⚠️ [spotdl-sync] Dashboard_Global devolvió HTTP ${dockerRes.status}`);
                }
            } catch (e) {
                console.warn('⚠️ [spotdl-sync] No se pudo contactar con Dashboard_Global:', e.message);
            }
        } else {
            console.warn('⚠️ [spotdl-sync] DOCKER_API_KEY no configurada; omitiendo reinicio remoto.');
        }

        await fetchJellyfinVideos();
        res.json({ success: true, count: cachedJellyfinVideos.length });
    } catch(e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================================================
// 🎧 HISTORIAL DE REPRODUCCIÓN CENTRALIZADO (Multi-sesión y Multi-dispositivo)
// ==========================================================================
const OMEN_PLAYBACK_HISTORY_FILE = IS_RUNNING_ON_OMEN ? PLAYBACK_HISTORY_FILE : '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\playback_history.json';
const OMEN_DAILY_LOG_FILE = IS_RUNNING_ON_OMEN ? DAILY_LOG_FILE : '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\data\\daily_listening_log.json';
let cachedPlaybackHistory = null;
let cachedDailyLog = null;

function formatLocalDateTimeMadrid(ts) {
    const d = new Date(ts);
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Europe/Madrid',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(d);
        const get = (t) => (parts.find(p => p.type === t) || {}).value || '00';
        const hour = get('hour') === '24' ? '00' : get('hour');
        return {
            date: `${get('year')}-${get('month')}-${get('day')}`,
            time: `${hour}:${get('minute')}`
        };
    } catch(e) {
        const pad = (n) => String(n).padStart(2, '0');
        return {
            date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
            time: `${pad(d.getHours())}:${pad(d.getMinutes())}`
        };
    }
}

function loadDailyLog() {
    if (cachedDailyLog) return cachedDailyLog;
    cachedDailyLog = [];
    if (fs.existsSync(DAILY_LOG_FILE)) {
        try {
            const parsed = safeJsonParse(fs.readFileSync(DAILY_LOG_FILE, 'utf8'), []);
            cachedDailyLog = Array.isArray(parsed) ? parsed : [];
        } catch(e) {
            console.error('Error leyendo daily_listening_log.json:', e.message);
        }
    }
    return cachedDailyLog;
}

function saveDailyLog() {
    try {
        const list = Array.isArray(cachedDailyLog) ? cachedDailyLog : [];
        // Mantener un máximo de 5000 reproducciones recientes
        if (list.length > 5000) {
            cachedDailyLog = list.slice(list.length - 5000);
        }
        const dataStr = JSON.stringify(cachedDailyLog, null, 2);
        safeAtomicWriteSync(DAILY_LOG_FILE, dataStr);
        if (!IS_RUNNING_ON_OMEN && !process.env.MUSICA_DATA_DIR) {
            try {
                if (fs.existsSync(path.dirname(OMEN_DAILY_LOG_FILE))) {
                    fs.writeFile(OMEN_DAILY_LOG_FILE, dataStr, 'utf8', () => {});
                }
            } catch(e) {}
        }
    } catch(e) {
        console.error('Error guardando daily_listening_log.json:', e.message);
    }
}

function appendDailyListeningEntry({ trackId, artist, title, playlistName, playlists, coverUrl, ts }) {
    const log = loadDailyLog();
    const isInternalPool = (p) => !p || /^(global_party|party_mix_|search_)/i.test(p);

    let cleanPlaylist = null;
    if (!isInternalPool(playlistName)) {
        cleanPlaylist = normalizePlaylistKey(playlistName);
    } else if (Array.isArray(playlists)) {
        const realPool = playlists.find(p => typeof p === 'string' && !isInternalPool(p));
        if (realPool) cleanPlaylist = normalizePlaylistKey(realPool);
    }

    // Deduplicar llamadas dobles del mismo tema dentro de 45 segundos mirando las últimas entradas recientes
    const startIdx = Math.max(0, log.length - 20);
    for (let i = log.length - 1; i >= startIdx; i--) {
        const entry = log[i];
        if (!entry) continue;
        if (Math.abs(ts - (entry.ts || 0)) >= 45000) break;
        if (entry.trackId === trackId) {
            let changed = false;
            if ((!entry.playlist || entry.playlist === 'Biblioteca') && cleanPlaylist) {
                entry.playlist = cleanPlaylist;
                changed = true;
            }
            if (!entry.coverUrl && coverUrl) {
                entry.coverUrl = coverUrl;
                changed = true;
            }
            if (changed) saveDailyLog();
            return;
        }
    }

    const { date, time } = formatLocalDateTimeMadrid(ts);
    let resolvedCover = coverUrl || null;
    if (!resolvedCover) {
        const meta = getTrackMetadata(artist, title);
        if (meta && meta.coverUrl) resolvedCover = meta.coverUrl;
    }

    log.push({
        ts,
        date,
        time,
        trackId,
        artist,
        title,
        playlist: cleanPlaylist || 'Biblioteca',
        coverUrl: resolvedCover
    });
    saveDailyLog();
}

function loadPlaybackHistory() {
    if (cachedPlaybackHistory) return cachedPlaybackHistory;
    cachedPlaybackHistory = {};
    if (fs.existsSync(PLAYBACK_HISTORY_FILE)) {
        try {
            cachedPlaybackHistory = safeJsonParse(fs.readFileSync(PLAYBACK_HISTORY_FILE, 'utf8'), {});
        } catch(e) {
            console.error('Error leyendo playback_history.json:', e.message);
        }
    }
    return cachedPlaybackHistory;
}

function savePlaybackHistory() {
    try {
        const dataStr = JSON.stringify(cachedPlaybackHistory || {}, null, 2);
        safeAtomicWriteSync(PLAYBACK_HISTORY_FILE, dataStr);
        if (!IS_RUNNING_ON_OMEN && !process.env.MUSICA_DATA_DIR) {
            try {
                if (fs.existsSync(path.dirname(OMEN_PLAYBACK_HISTORY_FILE))) {
                    fs.writeFile(OMEN_PLAYBACK_HISTORY_FILE, dataStr, 'utf8', () => {});
                }
            } catch(e) {}
        }
    } catch(e) {
        console.error('Error guardando playback_history.json:', e.message);
    }
}

app.get('/api/playback/history', (req, res) => {
    res.json(loadPlaybackHistory());
});

app.get('/api/history/daily', (req, res) => {
    try {
        const log = loadDailyLog();
        const byDay = {};
        for (const entry of log) {
            if (!entry || !entry.date) continue;
            if (!byDay[entry.date]) byDay[entry.date] = [];
            byDay[entry.date].push(entry);
        }

        const dates = Object.keys(byDay).sort((a, b) => b.localeCompare(a));
        const daysSummary = [];
        const entriesByDay = {};

        for (const date of dates) {
            const items = byDay[date];
            const counts = {};
            for (const it of items) {
                counts[it.trackId] = (counts[it.trackId] || 0) + 1;
            }
            const uniqueTracks = Object.keys(counts).length;
            const repeatCount = items.length - uniqueTracks;

            daysSummary.push({
                date,
                totalPlays: items.length,
                uniqueTracks,
                repeatCount
            });

            // Ordenar más reciente primero y anotar cuántas veces sonó cada canción ese día
            entriesByDay[date] = [...items].reverse().map(it => ({
                ...it,
                dayCount: counts[it.trackId] || 1
            }));
        }

        const todayStr = formatLocalDateTimeMadrid(Date.now()).date;
        res.json({
            today: todayStr,
            totalEntries: log.length,
            days: daysSummary,
            entriesByDay
        });
    } catch(e) {
        console.error('Error en /api/history/daily:', e.message);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/playback/mark-played', (req, res) => {
    try {
        const { artist, title, rawTitle, playlistName, playlists, coverUrl } = req.body;
        if (!artist || (!title && !rawTitle)) {
            return res.status(400).json({ error: 'Faltan parámetros' });
        }
        const hist = loadPlaybackHistory();
        const normArt = (artist || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const normTit = (title || rawTitle || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const trackId = `${normArt}__${normTit}`;

        const incomingPools = [];
        if (Array.isArray(playlists)) {
            for (const p of playlists) {
                if (typeof p === 'string' && p.trim() && !incomingPools.includes(p.trim())) {
                    incomingPools.push(p.trim());
                }
            }
        }
        if (typeof playlistName === 'string' && playlistName.trim() && !incomingPools.includes(playlistName.trim())) {
            incomingPools.push(playlistName.trim());
        }

        const now = Date.now();
        if (!hist[trackId]) {
            hist[trackId] = {
                artist,
                title: title || rawTitle,
                playCount: 1,
                lastPlayed: now,
                playlists: [...incomingPools]
            };
        } else {
            const isRecentDuplicate = Math.abs(now - (hist[trackId].lastPlayed || 0)) < 45000;
            if (!isRecentDuplicate) {
                hist[trackId].playCount = (hist[trackId].playCount || 0) + 1;
                hist[trackId].lastPlayed = now;
            }
            if (!Array.isArray(hist[trackId].playlists)) hist[trackId].playlists = [];
            for (const p of incomingPools) {
                if (!hist[trackId].playlists.includes(p)) {
                    hist[trackId].playlists.push(p);
                }
            }
        }

        savePlaybackHistory();
        appendDailyListeningEntry({
            trackId,
            artist,
            title: title || rawTitle,
            playlistName,
            playlists: incomingPools,
            coverUrl,
            ts: now
        });
        res.json({ success: true, trackId, playCount: hist[trackId].playCount, lastPlayed: hist[trackId].lastPlayed });
    } catch(e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/playback/reset-pool', (req, res) => {
    try {
        const { playlistName } = req.body;
        const hist = loadPlaybackHistory();
        if (playlistName) {
            for (const [k, v] of Object.entries(hist)) {
                if (v && v.playlists && v.playlists.includes(playlistName)) {
                    v.playlists = v.playlists.filter(p => p !== playlistName);
                }
            }
        }
        savePlaybackHistory();
        res.json({ success: true });
    } catch(e) {
        res.status(500).json({ error: e.message });
    }
});

// Endpoint: Generar o re-analizar pista con Gemini AI
app.post('/api/metadata/enrich-gemini', blockInPublicMode, async (req, res) => {
    const { artist, title } = req.body;
    if (!artist || !title) {
        return res.status(400).json({ error: 'artist y title son requeridos' });
    }
    try {
        const enriched = await enrichTrackMetadataWithGemini(artist, title);
        res.json({ success: true, metadata: enriched });
    } catch(e) {
        console.error('Error enriqueciendo metadata con Gemini:', e.message);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/analysis/generate', blockInPublicMode, async (req, res) => {
    const { artist, title, force } = req.body;
    if (!artist || !title) {
        return res.status(400).json({ error: 'artist y title son obligatorios' });
    }

    try {
        const cleanT = cleanTrackTitle(title);
        const meta = getTrackMetadata(artist, title);
        const analysis = await generateGeminiAnalysis(artist, cleanT, meta.album, meta.releaseYear);

        if (analysis) {
            const key = `${artist} - ${cleanT}`;
            cachedAnalyses[key] = analysis;
            cachedAnalyses[`${artist} - ${title}`] = analysis;
            cachedAnalyses[cleanT] = analysis;
            try {
                persistAnalysesDb();
            } catch(e) {
                console.error("Error persistiendo analysis en DB:", e.message);
            }
            return res.json({ success: true, analysis });
        }
        res.status(500).json({ error: 'No se pudo generar el análisis sónico' });
    } catch(e) {
        res.status(500).json({ error: e.message });
    }
});



// ==========================================================================
// 🖼️ Búsqueda de Carátulas Alternativas (Deezer + iTunes)
// ==========================================================================
app.get('/api/covers/search', blockInPublicMode, async (req, res) => {
    try {
        const query = (req.query.q || '').trim();
        const artistParam = (req.query.artist || '').trim();
        const albumParam = (req.query.album || '').trim();
        const titleParam = (req.query.title || '').trim();

        if (!query && !albumParam && !artistParam) {
            return res.status(400).json({ error: 'Parámetro de búsqueda requerido' });
        }

        const COMPILATION_REGEX = /\b(karaoke|tribute|greatest hits|best of|the hits|the best|gold|platinum|collection|anthology|definitive|remixes|anniversary|deluxe|edition)\b/i;
        const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');

        const targetArt = norm(artistParam);
        const targetAlb = norm(albumParam);

        const searchTerms = [];
        if (query) searchTerms.push(query);
        if (artistParam && albumParam) {
            const albTerm = `${artistParam} ${albumParam}`.trim();
            if (!searchTerms.includes(albTerm)) searchTerms.unshift(albTerm);
        }
        if (artistParam && titleParam) {
            const songTerm = `${artistParam} ${cleanTrackTitle(titleParam)}`.trim();
            if (!searchTerms.includes(songTerm)) searchTerms.push(songTerm);
        }

        const cleanQ = cleanTrackTitle(query);
        if (cleanQ && cleanQ.toLowerCase() !== query.toLowerCase() && !searchTerms.includes(cleanQ)) {
            searchTerms.push(cleanQ);
        }

        const results = [];
        const seenCovers = new Set();

        const addResult = (coverUrl, albumName, artistName, source) => {
            if (!coverUrl || typeof coverUrl !== 'string') return;
            const normUrl = coverUrl.trim();
            if (normUrl.startsWith('http') && !seenCovers.has(normUrl)) {
                seenCovers.add(normUrl);

                // Calcular puntuación de afinidad
                let score = 50;
                const aName = albumName || '';
                const artName = artistName || '';
                const normA = norm(aName);
                const normArt = norm(artName);

                if (targetAlb && normA) {
                    if (normA === targetAlb) score += 100;
                    else if (normA.includes(targetAlb) || targetAlb.includes(normA)) score += 50;
                }

                if (targetArt && normArt) {
                    if (normArt.includes(targetArt) || targetArt.includes(normArt)) score += 40;
                    else score -= 40; // Artista ajeno (ej. recopilatorio de otro autor)
                }

                if (COMPILATION_REGEX.test(aName)) {
                    score -= 35;
                }

                results.push({ 
                    coverUrl: normUrl, 
                    album: aName || 'Álbum Oficial', 
                    artist: artName || '',
                    source,
                    score 
                });
            }
        };

        // 1. Deezer API (Búsqueda por álbum y por pista)
        const fetchDeezer = async (term, isAlbumSearch = false) => {
            try {
                const encoded = encodeURIComponent(term);
                const fetches = [
                    fetch(`https://api.deezer.com/search/album?q=${encoded}&limit=12`, { signal: AbortSignal.timeout(4000) })
                ];
                if (!isAlbumSearch) {
                    fetches.push(fetch(`https://api.deezer.com/search?q=${encoded}&limit=12`, { signal: AbortSignal.timeout(4000) }));
                }

                const settled = await Promise.allSettled(fetches);

                // Álbumes
                if (settled[0].status === 'fulfilled' && settled[0].value.ok) {
                    const data = await settled[0].value.json();
                    if (data.data) {
                        data.data.forEach(a => {
                            if (a.cover_xl || a.cover_big) {
                                addResult(a.cover_xl || a.cover_big, a.title, (a.artist && a.artist.name) || '', 'Deezer');
                            }
                        });
                    }
                }

                // Pistas
                if (settled[1] && settled[1].status === 'fulfilled' && settled[1].value.ok) {
                    const data = await settled[1].value.json();
                    if (data.data) {
                        data.data.forEach(t => {
                            if (t.album && (t.album.cover_xl || t.album.cover_big)) {
                                addResult(t.album.cover_xl || t.album.cover_big, t.album.title, (t.artist && t.artist.name) || '', 'Deezer');
                            }
                        });
                    }
                }
            } catch (e) {}
        };

        // 2. iTunes API (Búsqueda por álbum y por canción)
        const fetchITunes = async (term, isAlbumSearch = false) => {
            try {
                const encoded = encodeURIComponent(term);
                const fetches = [
                    fetch(`https://itunes.apple.com/search?term=${encoded}&entity=album&limit=12`, { signal: AbortSignal.timeout(4000) })
                ];
                if (!isAlbumSearch) {
                    fetches.push(fetch(`https://itunes.apple.com/search?term=${encoded}&entity=song&limit=12`, { signal: AbortSignal.timeout(4000) }));
                }

                const settled = await Promise.allSettled(fetches);

                // Álbumes
                if (settled[0].status === 'fulfilled' && settled[0].value.ok) {
                    const data = await settled[0].value.json();
                    if (data.results) {
                        data.results.forEach(r => {
                            if (r.artworkUrl100) {
                                const hdUrl = r.artworkUrl100.replace('100x100bb', '1000x1000bb');
                                addResult(hdUrl, r.collectionName, r.artistName, 'iTunes / Apple Music');
                            }
                        });
                    }
                }

                // Canciones
                if (settled[1] && settled[1].status === 'fulfilled' && settled[1].value.ok) {
                    const data = await settled[1].value.json();
                    if (data.results) {
                        data.results.forEach(r => {
                            if (r.artworkUrl100) {
                                const hdUrl = r.artworkUrl100.replace('100x100bb', '1000x1000bb');
                                addResult(hdUrl, r.collectionName, r.artistName, 'iTunes / Apple Music');
                            }
                        });
                    }
                }
            } catch (e) {}
        };

        // Ejecutar búsquedas concurrentes ordenadas por prioridad
        const searchTasks = [];
        if (searchTerms[0]) {
            searchTasks.push(fetchDeezer(searchTerms[0], !!albumParam));
            searchTasks.push(fetchITunes(searchTerms[0], !!albumParam));
        }
        if (searchTerms[1]) {
            searchTasks.push(fetchDeezer(searchTerms[1], false));
            searchTasks.push(fetchITunes(searchTerms[1], false));
        }

        await Promise.allSettled(searchTasks);

        // Ordenar resultados por puntuación de relevancia
        results.sort((a, b) => b.score - a.score);

        res.json({ success: true, count: results.length, results });
    } catch(err) {
        console.error('Error en /api/covers/search:', err);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================================================
// ✏️ Corregir Artista/Título mal etiquetados en origen (ej. "Canción 2014")
// ==========================================================================
app.post('/api/track/rename', blockInPublicMode, async (req, res) => {
    try {
        const { oldArtist, oldTitle, newArtist, newTitle, duration } = req.body || {};
        if (!oldArtist || !oldTitle || !newArtist || !newTitle) {
            return res.status(400).json({ error: 'Faltan parámetros requeridos' });
        }
        const cleanNewArtist = sanitizeArtistTitleInput(newArtist);
        const cleanNewTitle = sanitizeArtistTitleInput(newTitle);
        if (!cleanNewArtist || !cleanNewTitle) {
            return res.status(400).json({ error: 'artist/title inválidos tras el saneado' });
        }
        titleOverrides[titleOverrideKey(oldArtist, oldTitle)] = { artist: cleanNewArtist, title: cleanNewTitle };
        saveTitleOverrides();

        // Parsear duración (soporta mm:ss, mm.ss, mm,ss o segundos directos)
        let updatedDurationMs = null;
        let updatedDurationFmt = null;
        if (duration !== undefined && duration !== null && String(duration).trim()) {
            const rawD = String(duration).trim().replace(',', '.');
            let durSec = 0;
            if (rawD.includes(':')) {
                const parts = rawD.split(':');
                durSec = (parseInt(parts[0], 10) || 0) * 60 + (parseFloat(parts[1]) || 0);
            } else if (rawD.includes('.')) {
                const parts = rawD.split('.');
                // Si el usuario escribe 3.59 significa 3 min 59 seg
                durSec = (parseInt(parts[0], 10) || 0) * 60 + (parseFloat(parts[1]) || 0);
            } else if (!isNaN(rawD)) {
                durSec = parseFloat(rawD);
            }
            if (durSec > 10) {
                updatedDurationMs = Math.round(durSec * 1000);
                const s = Math.round(durSec);
                updatedDurationFmt = `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
            }
        }

        // Limpiar claves viejas en metadataCache (con soporte de normalización NFD para no mutilar acentos)
        const stripAccents = (str) => (str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const oldNormTarget = `${stripAccents(oldArtist).replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '')}${stripAccents(cleanTrackTitle(oldTitle)).replace(/[^a-z0-9]/g, '')}`;
        for (const k of Object.keys(metadataCache)) {
            const normK = stripAccents(k).replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '');
            if (fuzzyNormKeyMatches(normK, oldNormTarget)) {
                delete metadataCache[k];
            }
        }

        // Si se actualizó la duración, fijarla INMEDIATAMENTE en la caché sin esperar llamadas online
        if (updatedDurationMs) {
            const cleanT = cleanTrackTitle(cleanNewTitle);
            const directKeys = [
                `${cleanNewArtist} - ${cleanNewTitle}`.toLowerCase(),
                `${cleanNewArtist} - ${cleanT}`.toLowerCase(),
                `${oldArtist} - ${oldTitle}`.toLowerCase(),
                `${cleanTrackKey(cleanNewArtist)}_${cleanTrackKey(cleanT)}`,
                cleanT.toLowerCase()
            ];
            for (const dk of directKeys) {
                metadataCache[dk] = metadataCache[dk] || {};
                metadataCache[dk].durationMs = updatedDurationMs;
                metadataCache[dk].durationFmt = updatedDurationFmt;
            }
            try { saveMetadataCache(); } catch(e){}
        }

        // Comprobación insensible a mayúsculas/acentos para ver si solo cambió la duración
        const normCmp = (s) => stripAccents(s).trim();
        const onlyDurationChanged = (normCmp(oldArtist) === normCmp(cleanNewArtist) && normCmp(oldTitle) === normCmp(cleanNewTitle));
        
        // Si el artista o título cambiaron, re-resolver metadata en segundo plano sin demorar la respuesta HTTP
        if (!onlyDurationChanged) {
            setImmediate(async () => {
                try {
                    let resolved = await resolveTrackMetadataOnline(cleanNewArtist, cleanNewTitle) || {};
                    if (updatedDurationMs) {
                        resolved.durationMs = updatedDurationMs;
                        resolved.durationFmt = updatedDurationFmt;
                    }
                    const cleanT = cleanTrackTitle(cleanNewTitle);
                    metadataCache[`${cleanNewArtist} - ${cleanNewTitle}`.toLowerCase()] = resolved;
                    metadataCache[`${cleanNewArtist} - ${cleanT}`.toLowerCase()] = resolved;
                    metadataCache[cleanT.toLowerCase()] = resolved;
                    const normKey = stripAccents(`${cleanNewArtist}${cleanT}`).replace(/[^a-z0-9]/g, '');
                    metadataCache[normKey] = resolved;
                    saveMetadataCacheDebounced();
                } catch(e) {
                    console.error('Error re-resolviendo metadata en background tras renombrar:', e.message);
                }
            });
        }

        invalidatePlaylistsCache();
        console.log(`✏️ [RENOMBRAR] "${oldArtist} - ${oldTitle}" -> "${cleanNewArtist} - ${cleanNewTitle}" (Duración: ${updatedDurationFmt || 'No modificada'})`);
        return res.json({ 
            success: true, 
            artist: cleanNewArtist, 
            title: cleanNewTitle,
            durationMs: updatedDurationMs,
            durationFmt: updatedDurationFmt
        });
    } catch(err) {
        console.error('Error en /api/track/rename:', err);
        return res.status(500).json({ error: err.message || 'Error interno del servidor' });
    }
});

// ==========================================================================
// 💾 Guardar Carátula Elegida para una Canción
// ==========================================================================
app.post('/api/covers/save', blockInPublicMode, (req, res) => {
    try {
        const { artist, title, rawTitle, coverUrl, album } = req.body;
        if (!artist || !title || !coverUrl) {
            return res.status(400).json({ error: 'artist, title y coverUrl son obligatorios' });
        }

        if (!metadataCache || Object.keys(metadataCache).length === 0) {
            loadMetadataCache();
        }

        const cleanT = cleanTrackTitle(title);
        const keysToUpdate = [
            `${artist} - ${title}`.toLowerCase(),
            `${artist} - ${cleanT}`.toLowerCase(),
            rawTitle ? `${artist} - ${rawTitle}`.toLowerCase() : null
        ].filter(Boolean);

        const normArt = (artist || '').toLowerCase().replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '');
        const normTit = cleanT.toLowerCase().replace(/[^a-z0-9]/g, '');
        const normTarget = `${normArt}${normTit}`;

        let existingMeta = null;
        for (const k of keysToUpdate) {
            if (metadataCache[k]) {
                existingMeta = metadataCache[k];
                break;
            }
        }
        if (!existingMeta) {
            for (const [k, meta] of Object.entries(metadataCache)) {
                let normK = k.toLowerCase().replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '');
                if (fuzzyNormKeyMatches(normK, normTarget)) {
                    existingMeta = meta;
                    break;
                }
            }
        }

        const newMeta = existingMeta ? { ...existingMeta } : {
            title: cleanT,
            artist: artist,
            album: album || 'Álbum',
            displayTitle: title
        };

        let effectiveCoverUrl = coverUrl;

        // Si es una imagen base64 (subida localmente), guardarla en disco
        if (coverUrl.startsWith('data:image/')) {
            const coversDir = path.join(__dirname, 'public/img/covers');
            if (!fs.existsSync(coversDir)) fs.mkdirSync(coversDir, { recursive: true });
            const ext = coverUrl.includes('png') ? 'png' : 'jpg';
            const filename = `cover_${Date.now()}.${ext}`;
            const base64Data = coverUrl.replace(/^data:image\/\w+;base64,/, '');
            fs.writeFileSync(path.join(coversDir, filename), Buffer.from(base64Data, 'base64'));
            effectiveCoverUrl = `/img/covers/${filename}`;

            // Copiar al OMEN si aplica
            if (!IS_RUNNING_ON_OMEN) {
                const remoteCoversDir = '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\public\\img\\covers';
                if (fs.existsSync(path.dirname(remoteCoversDir))) {
                    try {
                        if (!fs.existsSync(remoteCoversDir)) fs.mkdirSync(remoteCoversDir, { recursive: true });
                        fs.copyFileSync(path.join(coversDir, filename), path.join(remoteCoversDir, filename));
                    } catch(e){}
                }
            }
        }

                newMeta.coverUrl = effectiveCoverUrl;

        // Proteger el álbum de estudio original verificado:
        // Solo actualizar el nombre del álbum si la canción NO tenía álbum previo o tenía un genérico/desconocido,
        // o si se solicita forzarlo explícitamente con updateAlbum === true.
        const currentAlbum = (newMeta.album || '').trim();
        const isGenericAlbum = !currentAlbum || 
                               currentAlbum === 'Álbum Desconocido' || 
                               currentAlbum === 'Álbum' || 
                               currentAlbum === 'N/A' || 
                               currentAlbum === 'Álbum Oficial';

        const { updateAlbum } = req.body;
        if (album && album.trim() && (isGenericAlbum || updateAlbum === true)) {
            newMeta.album = album.trim();
        }

        // Actualizar en todas las variantes de clave
        keysToUpdate.forEach(k => {
            metadataCache[k] = newMeta;
        });
        if (normTarget) {
            metadataCache[normTarget] = newMeta;
        }

        // Buscar variantes adicionales que contengan normTarget
        for (const [k, meta] of Object.entries(metadataCache)) {
            let normK = k.toLowerCase().replace(/,/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9]/g, '');
            if (normK === normTarget || (normTarget.length >= MIN_FUZZY_MATCH_LEN && normK.length > 6 && normK.includes(normTarget))) {
                metadataCache[k] = newMeta;
            }
        }

        saveMetadataCache();
        invalidatePlaylistsCache();
        console.log(`[COVER UPDATE] Nueva carátula asignada para "${artist} - ${title}": ${effectiveCoverUrl} (${newMeta.album})`);

        res.json({ success: true, coverUrl: effectiveCoverUrl, album: newMeta.album });
    } catch(err) {
        console.error('Error en /api/covers/save:', err);
        res.status(500).json({ error: err.message });
    }
});

function resolveTrackCategory(artist, cleanT, category) {
    let targetCategory = category || 'Siglo XXI';
    const normInitialCat = (targetCategory || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (!normInitialCat.includes('espanol') && !normInitialCat.includes('latina') && !normInitialCat.includes('viejuna') && !normInitialCat.includes('sigloxxi') && !normInitialCat.includes('dance')) {
        const folders = ['Española', 'Música latina', 'Música viejuna', 'Siglo XXI', 'Dance'];
        for (const f of folders) {
            const checkDir = path.join(OMEN_MUSIC_DIR, f);
            if (fs.existsSync(checkDir)) {
                const wanted = cleanTrackKey(artist) + '_' + cleanTrackKey(cleanT);
                const wantedTKey = cleanTrackKey(cleanT);
                const wantedArtistKey = cleanTrackKey(artist.split(/[,&]/)[0]);
                try {
                    const files = fs.readdirSync(checkDir);
                    if (files.some(file => {
                        const fb = cleanTrackKey(file.replace(/\.mp3$/i, ''));
                        return fuzzyTrackFileMatches(fb, wanted, wantedTKey, wantedArtistKey);
                    })) {
                        return f;
                    }
                } catch(e){}
            }
        }
    }
    return targetCategory;
}

const MAX_UPLOAD_BYTES = 60 * 1024 * 1024; // 60MB: de sobra para cualquier pista de audio; evita llenar el disco con una subida arbitrariamente grande.

app.post('/api/track/upload-replace', blockInPublicMode, (req, res) => {
    try {
        let { artist, title, category } = req.query;
        if (!artist || !title) {
            return res.status(400).json({ error: 'Faltan parámetros requeridos (artist, title)' });
        }
        artist = sanitizeArtistTitleInput(artist);
        title = sanitizeArtistTitleInput(title);
        if (!artist || !title) {
            return res.status(400).json({ error: 'artist/title inválidos tras el saneado' });
        }

        const declaredLength = parseInt(req.headers['content-length'], 10);
        if (declaredLength && declaredLength > MAX_UPLOAD_BYTES) {
            return res.status(413).json({ error: `Archivo demasiado grande (máximo ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)` });
        }

        const cleanT = cleanTrackTitle(title);
        const targetCategory = resolveTrackCategory(artist, cleanT, category);
        const targetFolder = path.join(OMEN_MUSIC_DIR, targetCategory);

        if (!fs.existsSync(targetFolder)) {
            try { fs.mkdirSync(targetFolder, { recursive: true }); } catch(e){}
        }

        let targetFileName = `${artist} - ${cleanT}.mp3`;
        let targetFilePath = path.join(targetFolder, targetFileName);

        if (fs.existsSync(targetFolder)) {
            const files = fs.readdirSync(targetFolder);
            const wantedNorm = cleanTrackKey(artist) + '_' + cleanTrackKey(cleanT);
            const wantedTKey = cleanTrackKey(cleanT);
            const wantedArtistKey = cleanTrackKey(artist.split(/[,&]/)[0]);
            const matchFile = files.find(f => {
                if (!f.toLowerCase().endsWith('.mp3')) return false;
                const fBase = f.replace(/\.mp3$/i, '');
                const fNorm = cleanTrackKey(fBase);
                return fuzzyTrackFileMatches(fNorm, wantedNorm, wantedTKey, wantedArtistKey);
            });
            if (matchFile) {
                targetFileName = matchFile;
                targetFilePath = path.join(targetFolder, matchFile);
            }
        }

        const tempDir = path.join(__dirname, 'data');
        if (!fs.existsSync(tempDir)) try { fs.mkdirSync(tempDir, { recursive: true }); } catch(e){}
        const tempUploadPath = path.join(tempDir, `upload_${Date.now()}_temp.raw`);
        const fileStream = fs.createWriteStream(tempUploadPath);

        // Por si Content-Length falta o miente (chunked transfer): corta la subida en marcha
        // si se pasa del límite, en vez de escribir un archivo arbitrariamente grande a disco.
        let receivedBytes = 0;
        let aborted = false;
        req.on('data', (chunk) => {
            receivedBytes += chunk.length;
            if (!aborted && receivedBytes > MAX_UPLOAD_BYTES) {
                aborted = true;
                fileStream.destroy();
                req.destroy();
                try { fs.unlinkSync(tempUploadPath); } catch(e){}
                if (!res.headersSent) {
                    res.status(413).json({ error: `Archivo demasiado grande (máximo ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)` });
                }
            }
        });

        req.pipe(fileStream);

        fileStream.on('finish', async () => {
            if (aborted) return;
            try {
                if (!fs.existsSync(tempUploadPath)) {
                    return res.status(400).json({ error: 'No se recibió ningún dato de audio' });
                }
                const stats = fs.statSync(tempUploadPath);
                if (stats.size < 50000) {
                    try { fs.unlinkSync(tempUploadPath); } catch(e){}
                    return res.status(400).json({ error: 'El archivo subido es demasiado pequeño o inválido (' + stats.size + ' bytes).' });
                }

                const binDir = path.join(__dirname, 'bin');
                const ffmpegBin = fs.existsSync(path.join(binDir, 'ffmpeg.exe')) ? `"${path.join(binDir, 'ffmpeg.exe')}"` : 'ffmpeg';
                const finalTempMp3 = path.join(tempDir, `final_converted_${Date.now()}.mp3`);

                // Normalización y conversión limpia a MP3 320k
                const convertCmd = `${ffmpegBin} -y -i "${tempUploadPath}" -vn -c:a libmp3lame -b:a 320k "${finalTempMp3}"`;
                await new Promise((resolve) => {
                    const { exec } = require('child_process');
                    execWithTreeKill(convertCmd, { timeout: 40000, windowsHide: true }, () => resolve());
                });

                const pathToCopy = (fs.existsSync(finalTempMp3) && fs.statSync(finalTempMp3).size >= 50000)
                    ? finalTempMp3
                    : tempUploadPath;

                fs.copyFileSync(pathToCopy, targetFilePath);
                try { fs.unlinkSync(tempUploadPath); } catch(e){}
                try { if (fs.existsSync(finalTempMp3)) fs.unlinkSync(finalTempMp3); } catch(e){}

                // Restablecer sincronización de letras a 0.0s
                try {
                    const lrcurl = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(cleanT)}`;
                    const lrcres = await fetchLrclib(lrcurl, 8000);
                    if (lrcres && lrcres.ok) {
                        const lrcdata = await lrcres.json();
                        if (lrcdata.syncedLyrics) {
                            let freshLyrics = parseLrc(lrcdata.syncedLyrics);
                            if (freshLyrics) {
                                freshLyrics = await translateLyricsBatch(freshLyrics);
                                cachedLyricsDb[`${artist} - ${title}`] = freshLyrics;
                                cachedLyricsDb[`${artist} - ${cleanT}`] = freshLyrics;
                                cachedLyricsDb[cleanT] = freshLyrics;
                                saveLyricsDbDebounced();
                            }
                        }
                    }
                } catch(e) {}

                invalidateCollectionIndex();

                const relUrl = `/media-music/${encodeURIComponent(targetCategory)}/${encodeURIComponent(targetFileName)}`;
                console.log(`✅ [UPLOAD REPLACE] Audio subido con éxito para "${artist} - ${cleanT}" en: ${targetFilePath}`);
                return res.json({
                    success: true,
                    message: 'Pista de audio reemplazada con éxito',
                    relUrl: relUrl,
                    fileName: targetFileName
                });
            } catch(err) {
                console.error('Error procesando archivo subido:', err);
                return res.status(500).json({ error: 'Error procesando archivo: ' + err.message });
            }
        });

        fileStream.on('error', (err) => {
            if (aborted) return;
            console.error('Error escribiendo stream:', err);
            if (!res.headersSent) res.status(500).json({ error: err.message });
        });
    } catch(e) {
        console.error('Error en upload-replace:', e);
        res.status(500).json({ error: e.message });
    }
});

// Helper: resolver carpeta destino física en OMEN_MUSIC_DIR para añadir una canción nueva a una lista
function resolveManualAddFolder(playlistName) {
    const normList = normalizePlaylistKey(playlistName || 'Música viejuna');
    const robertoCandidate = path.join(OMEN_MUSIC_DIR, `${normList} Roberto`);
    if ((normList === 'Música viejuna' || normList === 'Siglo XXI') && fs.existsSync(robertoCandidate)) {
        return { folderName: `${normList} Roberto`, folderPath: robertoCandidate, playlist: normList };
    }
    const basePath = path.join(OMEN_MUSIC_DIR, normList);
    if (!fs.existsSync(basePath)) {
        try { fs.mkdirSync(basePath, { recursive: true }); } catch(e) {}
    }
    return { folderName: normList, folderPath: basePath, playlist: normList };
}

// Helper: enriquecer en segundo plano metadatos y letra tras añadir una canción manual
function enrichNewlyAddedTrackInBackground(artist, cleanT) {
    setImmediate(async () => {
        try {
            const resolved = await resolveTrackMetadataOnline(artist, cleanT);
            if (resolved) {
                const stripAcc = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
                metadataCache[`${artist} - ${cleanT}`.toLowerCase()] = resolved;
                metadataCache[cleanT.toLowerCase()] = resolved;
                const normKey = stripAcc(`${artist}${cleanT}`).replace(/[^a-z0-9]/g, '');
                metadataCache[normKey] = resolved;
                saveMetadataCacheDebounced();
                invalidatePlaylistsCache();
            }
        } catch(e) {}
        try {
            const lrcurl = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(cleanT)}`;
            const lrcres = await fetchLrclib(lrcurl, 8000);
            if (lrcres && lrcres.ok) {
                const lrcdata = await lrcres.json();
                if (lrcdata.syncedLyrics) {
                    let freshLyrics = parseLrc(lrcdata.syncedLyrics);
                    if (freshLyrics) {
                        freshLyrics = await translateLyricsBatch(freshLyrics);
                        cachedLyricsDb[`${artist} - ${cleanT}`] = freshLyrics;
                        cachedLyricsDb[cleanT] = freshLyrics;
                        saveLyricsDbDebounced();
                    }
                }
            }
        } catch(e) {}
    });
}

// API: Añadir canción manual subiendo archivo MP3/M4A/FLAC/WAV/OGG desde el navegador
app.post('/api/track/add-manual-upload', blockInPublicMode, (req, res) => {
    try {
        let { artist, title, playlist } = req.query;
        if (!artist || !title) {
            return res.status(400).json({ error: 'Artista y título son obligatorios' });
        }
        artist = sanitizeArtistTitleInput(artist);
        title = sanitizeArtistTitleInput(title);
        if (!artist || !title) {
            return res.status(400).json({ error: 'Artista o título inválidos tras el saneado' });
        }

        const declaredLength = parseInt(req.headers['content-length'], 10);
        if (declaredLength && declaredLength > MAX_UPLOAD_BYTES) {
            return res.status(413).json({ error: `Archivo demasiado grande (máximo ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)` });
        }

        const cleanT = cleanTrackTitle(title);
        const { folderName, folderPath, playlist: normPlaylist } = resolveManualAddFolder(playlist);
        const targetFileName = `${artist} - ${cleanT}.mp3`;
        const targetFilePath = path.join(folderPath, targetFileName);

        const tempDir = path.join(__dirname, 'data');
        if (!fs.existsSync(tempDir)) try { fs.mkdirSync(tempDir, { recursive: true }); } catch(e){}
        const tempUploadPath = path.join(tempDir, `manual_upload_${Date.now()}.raw`);
        const fileStream = fs.createWriteStream(tempUploadPath);

        let receivedBytes = 0;
        let aborted = false;
        req.on('data', (chunk) => {
            receivedBytes += chunk.length;
            if (!aborted && receivedBytes > MAX_UPLOAD_BYTES) {
                aborted = true;
                fileStream.destroy();
                req.destroy();
                try { fs.unlinkSync(tempUploadPath); } catch(e){}
                if (!res.headersSent) {
                    res.status(413).json({ error: `Archivo demasiado grande (máximo ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)` });
                }
            }
        });

        req.pipe(fileStream);

        fileStream.on('finish', async () => {
            if (aborted) return;
            try {
                if (!fs.existsSync(tempUploadPath) || fs.statSync(tempUploadPath).size < 50000) {
                    try { if (fs.existsSync(tempUploadPath)) fs.unlinkSync(tempUploadPath); } catch(e){}
                    return res.status(400).json({ error: 'El archivo subido es demasiado pequeño o inválido.' });
                }

                const binDir = path.join(__dirname, 'bin');
                const ffmpegBin = fs.existsSync(path.join(binDir, 'ffmpeg.exe')) ? `"${path.join(binDir, 'ffmpeg.exe')}"` : 'ffmpeg';
                const finalTempMp3 = path.join(tempDir, `manual_converted_${Date.now()}.mp3`);

                const convertCmd = `${ffmpegBin} -y -i "${tempUploadPath}" -vn -c:a libmp3lame -b:a 320k "${finalTempMp3}"`;
                await new Promise((resolve) => {
                    execWithTreeKill(convertCmd, { timeout: 45000, windowsHide: true }, () => resolve());
                });

                const pathToCopy = (fs.existsSync(finalTempMp3) && fs.statSync(finalTempMp3).size >= 50000)
                    ? finalTempMp3
                    : tempUploadPath;

                fs.copyFileSync(pathToCopy, targetFilePath);
                try { fs.unlinkSync(tempUploadPath); } catch(e){}
                try { if (fs.existsSync(finalTempMp3)) fs.unlinkSync(finalTempMp3); } catch(e){}

                registerManualTrack(normPlaylist, artist, cleanT);
                invalidateAudioCache();
                invalidatePlaylistsCache();
                invalidateCollectionIndex();
                enrichNewlyAddedTrackInBackground(artist, cleanT);

                const relUrl = `/media-music/${encodeURIComponent(folderName)}/${encodeURIComponent(targetFileName)}`;
                console.log(`✅ [ADD MANUAL UPLOAD] Añadida "${artist} - ${cleanT}" a [${normPlaylist}] en: ${targetFilePath}`);
                return res.json({
                    success: true,
                    artist,
                    title: cleanT,
                    playlist: normPlaylist,
                    fileName: targetFileName,
                    relUrl
                });
            } catch(err) {
                console.error('Error procesando subida manual:', err);
                return res.status(500).json({ error: 'Error procesando archivo: ' + err.message });
            }
        });

        fileStream.on('error', (err) => {
            if (aborted) return;
            if (!res.headersSent) res.status(500).json({ error: err.message });
        });
    } catch(e) {
        console.error('Error en /api/track/add-manual-upload:', e);
        res.status(500).json({ error: e.message });
    }
});

// API: Añadir canción manual desde URL de YouTube/SoundCloud o búsqueda automática
app.post('/api/track/add-manual-url', blockInPublicMode, async (req, res) => {
    try {
        let { artist, title, playlist, url } = req.body || {};
        if (!artist || !title) {
            return res.status(400).json({ error: 'Artista y título son obligatorios' });
        }
        artist = sanitizeArtistTitleInput(artist);
        title = sanitizeArtistTitleInput(title);
        if (!artist || !title) {
            return res.status(400).json({ error: 'Artista o título inválidos tras el saneado' });
        }

        const cleanT = cleanTrackTitle(title);
        const { folderName, folderPath, playlist: normPlaylist } = resolveManualAddFolder(playlist);
        const targetFileName = `${artist} - ${cleanT}.mp3`;
        const targetFilePath = path.join(folderPath, targetFileName);
        const tempOutput = path.join(__dirname, 'data', `manual_yt_${Date.now()}.mp3`);

        const ytdlpBin = resolveYtDlpBin();
        const ffmpegDir = resolveFfmpegDir();
        const cookiesArg = getYtDlpCookiesArg();

        let targetSource = '';
        const trimmedUrl = (url || '').trim();
        if (trimmedUrl) {
            if (!/^https?:\/\//i.test(trimmedUrl)) {
                return res.status(400).json({ error: 'El enlace debe comenzar por http:// o https://' });
            }
            targetSource = trimmedUrl;
        } else {
            targetSource = `ytsearch1:${artist} ${cleanT} audio`;
        }

        console.log(`⬇️ [ADD MANUAL URL] Descargando "${artist} - ${cleanT}" para [${normPlaylist}] desde: ${targetSource}`);
        const dlCmd = `${ytdlpBin} ${cookiesArg} --ffmpeg-location "${ffmpegDir}" -x --audio-format mp3 --audio-quality 0 --no-playlist -o "${tempOutput}" "${targetSource.replace(/"/g, '')}"`.replace(/\s+/g, ' ');

        const dlResult = await new Promise((resolve) => {
            execWithTreeKill(dlCmd, { maxBuffer: 10 * 1024 * 1024, timeout: 90000, windowsHide: true }, (err, stdout, stderr) => {
                if (!err && fs.existsSync(tempOutput) && fs.statSync(tempOutput).size >= 100000) {
                    return resolve({ ok: true });
                }
                resolve({ ok: false, stderr: (stderr || '').slice(-300) });
            });
        });

        if (!dlResult.ok) {
            try { if (fs.existsSync(tempOutput)) fs.unlinkSync(tempOutput); } catch(e){}
            return res.status(500).json({ error: 'No se pudo descargar el audio desde ese enlace/búsqueda. Prueba con otro enlace de YouTube o sube el MP3 directamente.' });
        }

        fs.copyFileSync(tempOutput, targetFilePath);
        try { fs.unlinkSync(tempOutput); } catch(e){}

        registerManualTrack(normPlaylist, artist, cleanT);
        invalidateAudioCache();
        invalidatePlaylistsCache();
        invalidateCollectionIndex();
        enrichNewlyAddedTrackInBackground(artist, cleanT);

        const relUrl = `/media-music/${encodeURIComponent(folderName)}/${encodeURIComponent(targetFileName)}`;
        console.log(`✅ [ADD MANUAL URL] Guardada "${artist} - ${cleanT}" en [${normPlaylist}]: ${targetFilePath}`);
        return res.json({
            success: true,
            artist,
            title: cleanT,
            playlist: normPlaylist,
            fileName: targetFileName,
            relUrl
        });
    } catch(e) {
        console.error('Error en /api/track/add-manual-url:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/track/detail', async (req, res) => {
    const { artist, title } = req.query;
    if (!artist || !title) {
        return res.status(400).json({ error: 'Se requieren los parámetros artist y title' });
    }

    let analysis = findAnalysisForTrack(artist, title);

    // Si no hay análisis, lanzar la generación con IA en segundo plano sin bloquear la respuesta de letras
    // (nunca desde el acceso público: solo puede ver análisis ya existentes, no generar nuevos y gastar cuota).
    if ((!analysis || isGenericAnalysis(analysis)) && !isPublicHost(req)) {
        const cleanT = cleanTrackTitle(title);
        const meta = getTrackMetadata(artist, title);
        generateGeminiAnalysis(artist, cleanT, meta.album, meta.releaseYear).then(aiAnalysis => {
            if (aiAnalysis && !isGenericAnalysis(aiAnalysis)) {
                const key = `${artist} - ${cleanT}`;
                cachedAnalyses[key] = aiAnalysis;
                cachedAnalyses[`${artist} - ${title}`] = aiAnalysis;
                cachedAnalyses[cleanT] = aiAnalysis;
                try {
                    persistAnalysesDb();
                } catch(e){}
            }
        }).catch(()=>{});
    }

    let parsedLyrics = findLyricsForTrack(artist, title);
    // Si la letra en caché era solo texto plano sin marcas de tiempo, intentar mejorarla con letra sincronizada (salvo que sea instrumental)
    if (parsedLyrics && parsedLyrics.length > 0 && !parsedLyrics.some(l => l.seconds !== undefined || l.time !== undefined || l.instrumental)) {
        parsedLyrics = null;
    }
    const videoMap = scanVideoFiles();
    const cleanKey = `${artist} - ${title}`.toLowerCase().replace(/[^a-z0-9]/g, '');
    const videoInfo = videoMap.get(cleanKey);

    if (!parsedLyrics) {
        if (videoInfo) {
            if (videoInfo.srt) parsedLyrics = parseLyricsFile(path.join(OMEN_VIDEOS_DIR, videoInfo.srt));
            else if (videoInfo.lrc) parsedLyrics = parseLyricsFile(path.join(OMEN_VIDEOS_DIR, videoInfo.lrc));
        }

        if (!parsedLyrics) {
            try {
                const lrcRes = await searchLrclibCascade(artist, title);
                if (lrcRes) {
                    if (lrcRes.syncedLyrics) {
                        parsedLyrics = parseLrc(lrcRes.syncedLyrics);
                    } else if (lrcRes.plainLyrics) {
                        parsedLyrics = lrcRes.plainLyrics.split('\n').filter(l => l.trim()).map(l => ({ text: l.trim() }));
                    } else if (lrcRes.instrumental) {
                        parsedLyrics = [{ instrumental: true, text: 'Pista Instrumental' }];
                    }
                }
            } catch(e) {
                console.error('Error buscando letra en cascada LRCLIB:', e.message);
            }
        }

        // Traducir inmediatamente con caché en memoria y guardar (si no es instrumental)
        if (parsedLyrics && parsedLyrics.length > 0) {
            const isInst = parsedLyrics.some(l => l.instrumental);
            if (!isInst) {
                try {
                    parsedLyrics = await translateLyricsBatch(parsedLyrics);
                } catch(e){}
            }
            const cleanT = cleanTrackTitle(title);
            const danceT = cleanDanceTrackTitle(cleanT);
            const primArtist = getArtistTokens(artist)[0] || artist;
            cachedLyricsDb[`${artist} - ${title}`] = parsedLyrics;
            cachedLyricsDb[`${artist} - ${cleanT}`] = parsedLyrics;
            cachedLyricsDb[`${artist} - ${danceT}`] = parsedLyrics;
            cachedLyricsDb[`${primArtist} - ${cleanT}`] = parsedLyrics;
            cachedLyricsDb[`${primArtist} - ${danceT}`] = parsedLyrics;
            cachedLyricsDb[cleanT] = parsedLyrics;
            cachedLyricsDb[danceT] = parsedLyrics;
            try {
                saveLyricsDbDebounced();
            } catch(e){}
        }
    }

    if (parsedLyrics && parsedLyrics.length > 0 && !parsedLyrics.some(l => l.instrumental)) {
        const hasUntranslated = parsedLyrics.some(l => (l.text || '').trim().length > 3 && !l.translation);
        if (hasUntranslated) {
            try {
                parsedLyrics = await translateLyricsBatch(parsedLyrics);
                const cleanT = cleanTrackTitle(title);
                const danceT = cleanDanceTrackTitle(cleanT);
                const primArtist = getArtistTokens(artist)[0] || artist;
                cachedLyricsDb[`${artist} - ${title}`] = parsedLyrics;
                cachedLyricsDb[`${artist} - ${cleanT}`] = parsedLyrics;
                cachedLyricsDb[`${artist} - ${danceT}`] = parsedLyrics;
                cachedLyricsDb[`${primArtist} - ${cleanT}`] = parsedLyrics;
                cachedLyricsDb[`${primArtist} - ${danceT}`] = parsedLyrics;
                cachedLyricsDb[cleanT] = parsedLyrics;
                cachedLyricsDb[danceT] = parsedLyrics;
                try {
                    saveLyricsDbDebounced();
                } catch(e){}
            } catch(e){}
        }
    }

    const meta = getTrackMetadata(artist, title);

    let finalYear = meta.releaseYear || '2000';
    let finalDate = meta.releaseDate || `${finalYear}-01-01`;
    if (analysis && analysis.year && analysis.year !== '2000') {
        const aYr = parseInt(analysis.year, 10);
        const mYr = parseInt(finalYear, 10) || 0;
        if (mYr > aYr || mYr > 2024 || mYr === 2000) {
            finalYear = analysis.year;
            finalDate = `${analysis.year}-01-01`;
        }
    }

    const isCompilationCheck = (a) => !a || /\b(greatest hits|best of|esencial|the essential|the best|antolog|recopilator|éxitos|exitos|colecci|superéxitos|collection|singles|definitive|the hits|platinum|gold)\b/i.test(a);
    let finalAlbum = meta.album;
    if (analysis && (analysis.originalAlbum || analysis.album) && (!finalAlbum || isCompilationCheck(finalAlbum))) {
        finalAlbum = analysis.originalAlbum || analysis.album;
    }

    const isInst = (parsedLyrics && (parsedLyrics.isInstrumental || parsedLyrics.some(l => l.instrumental))) || false;

    res.json({
        artist: artist,
        title: cleanTrackTitle(meta.displayTitle || title),
        album: cleanAlbumTitle(finalAlbum),
        releaseDate: finalDate,
        releaseYear: finalYear,
        durationFmt: meta.durationFmt || '03:30',
        label: meta.label || (analysis && analysis.label) || 'Sello Discográfico Principal',
        genre: meta.genre || (analysis && analysis.genre) || 'Pop / Rock / Dance',
        audioUrl: (scanAudioFiles().get(`${artist} - ${title}`.toLowerCase().replace(/[^a-z0-9]/g, '')) || {}).relUrl || null,
        videoItem: jellyfinVideosLookup.get(cleanTrackKey(`${artist} ${title}`)) || 
                   jellyfinVideosLookup.get(cleanTrackKey(title)) || 
                   jellyfinVideosLookup.get(cleanTrackKey(`${artist} - ${title}`)) || null,
        composers: meta.composers || (analysis && analysis.composers) || artist,
        geminiEnriched: meta.geminiEnriched || false,
        isInstrumental: isInst,
        lyrics: isInst ? [] : (parsedLyrics || []).map(l => ({
            ...l,
            translation: (l.translation && l.translation.trim().toLowerCase() !== (l.text || '').trim().toLowerCase()) ? l.translation : null
        })),
        analysis: analysis
    });
});





// ==========================================================================
// API: Galería de Imágenes del Artista / Grupo (TheAudioDB + Deezer)
// ==========================================================================
const artistImagesCache = new Map();

function extractArtistsList(rawArtist) {
    if (!rawArtist || typeof rawArtist !== 'string') return [];
    
    const intactArtists = [
        'Earth, Wind & Fire', 'Crosby, Stills, Nash & Young', 'AC/DC', 
        'Kool & The Gang', 'Simon & Garfunkel', 'Brooks & Dunn',
        'Juan Luis Guerra 4.40', 'Juan Luis Guerra 440'
    ];
    for (const intact of intactArtists) {
        if (rawArtist.toLowerCase() === intact.toLowerCase()) {
            return [rawArtist.trim()];
        }
    }

    let s = rawArtist;
    s = s.replace(/\s+(feat\.?|ft\.?|featuring|with|con)\s+/gi, ' _SEP_ ');
    s = s.replace(/\s+([&+x/])\s+/gi, ' _SEP_ ');
    s = s.replace(/,\s+/g, ' _SEP_ ');
    s = s.replace(/\s+y\s+/gi, ' _SEP_ ');

    const parts = s.split(' _SEP_ ')
        .map(p => p.trim())
        .filter(p => p.length > 1 && !/^\d+$/.test(p));

    return parts.length > 0 ? Array.from(new Set(parts)) : [rawArtist.trim()];
}

async function fetchSingleArtistImages(artistName) {
    const images = [];
    const seenUrls = new Set();

    function addImg(url) {
        if (!url || typeof url !== 'string') return;
        const cleanUrl = url.trim();
        if (!cleanUrl.startsWith('http')) return;
        if (!seenUrls.has(cleanUrl)) {
            seenUrls.add(cleanUrl);
            images.push(cleanUrl);
        }
    }

    // 1. TheAudioDB
    try {
        const tadbUrl = `https://www.theaudiodb.com/api/v1/json/2/search.php?s=${encodeURIComponent(artistName)}`;
        const tadbRes = await fetch(tadbUrl, { signal: AbortSignal.timeout(4000) });
        if (tadbRes.ok) {
            const data = await tadbRes.json();
            if (data && data.artists && data.artists.length > 0) {
                const a = data.artists[0];
                const fields = ['strArtistFanart', 'strArtistFanart2', 'strArtistFanart3', 'strArtistFanart4', 'strArtistThumb', 'strArtistWideThumb'];
                for (const f of fields) addImg(a[f]);
            }
        }
    } catch(e) {}

    // 2. Deezer
    try {
        const dzUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=1`;
        const dzRes = await fetch(dzUrl, { signal: AbortSignal.timeout(4000) });
        if (dzRes.ok) {
            const dzData = await dzRes.json();
            if (dzData && dzData.data && dzData.data.length > 0) {
                const da = dzData.data[0];
                addImg(da.picture_xl);
                addImg(da.picture_big);
            }
        }
    } catch(e) {}

    return images;
}

app.get('/api/artist/images', async (req, res) => {
    const rawArtist = req.query.artist;
    if (!rawArtist) return res.json({ success: true, images: [], items: [] });

    const artistKey = cleanTrackKey(rawArtist);
    if (artistImagesCache.has(artistKey)) {
        const cached = artistImagesCache.get(artistKey);
        return res.json({ success: true, artist: rawArtist, images: cached.images, items: cached.items });
    }

    const artists = extractArtistsList(rawArtist);
    let combinedItems = [];

    if (artists.length > 1) {
        // Múltiples cantantes en colaboración: buscar para cada uno en paralelo
        const results = await Promise.all(artists.map(a => fetchSingleArtistImages(a)));
        const maxLen = Math.max(...results.map(r => r.length), 0);

        for (let i = 0; i < maxLen; i++) {
            for (let aIdx = 0; aIdx < artists.length; aIdx++) {
                const artistName = artists[aIdx];
                const imgList = results[aIdx];
                if (imgList && imgList[i]) {
                    combinedItems.push({
                        url: imgList[i],
                        artist: artistName
                    });
                }
            }
        }
    } else {
        // Artista solista o grupo individual
        const singleArtist = artists[0] || rawArtist;
        const images = await fetchSingleArtistImages(singleArtist);
        combinedItems = images.map(u => ({ url: u, artist: singleArtist }));
    }

    // Fallback: si no hubo fotos, probar con el rawArtist original completo
    if (combinedItems.length === 0) {
        const fallbackImgs = await fetchSingleArtistImages(rawArtist);
        combinedItems = fallbackImgs.map(u => ({ url: u, artist: rawArtist }));
    }

    const images = combinedItems.map(item => item.url);
    const resultPayload = { images, items: combinedItems };
    artistImagesCache.set(artistKey, resultPayload);

    res.json({ success: true, artist: rawArtist, images, items: combinedItems });
});


// API: Ahora suena en la radio (Extracción de metadatos ICY en tiempo real)
// ==========================================================================
const httpsLib = require('https');
const radioNowPlayingCache = new Map();

// Whitelist de hosts de emisoras conocidas (debe reflejar la lista `radioStations` del
// frontend). Evita que /api/radio/now-playing actúe como proxy SSRF hacia cualquier URL
// arbitraria que envíe el cliente.
const ALLOWED_RADIO_STREAM_HOSTS = new Set([
    'hitfm.kissfmradio.cires21.com',
    's3.we4stream.com',
    'playerservices.streamtheworld.com',
    'kissfm.kissfmradio.cires21.com',
    'cadena100-streamers-mp3.flumotion.com',
    'flucast10-o-cloud.flumotion.com',
    'ibizaglobalradio.streaming-pro.com',
    'liveradio.ondacero.es',
    'flucast35-h-cloud.flumotion.com',
    'stream.flaixbac.cat'
]);

function isAllowedRadioStreamUrl(streamUrl) {
    try {
        const parsed = new URL(streamUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        return ALLOWED_RADIO_STREAM_HOSTS.has(parsed.hostname.toLowerCase());
    } catch(e) {
        return false;
    }
}

function fetchIcyMetadata(streamUrl) {
    return new Promise((resolve) => {
        try {
            if (!isAllowedRadioStreamUrl(streamUrl)) {
                return resolve(null);
            }
            const parsed = new URL(streamUrl);
            const lib = parsed.protocol === 'https:' ? httpsLib : http;
            const req = lib.get(streamUrl, {
                headers: {
                    'Icy-MetaData': '1',
                    'User-Agent': 'VLC/3.0.18 LibVLC/3.0.18'
                }
            }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    return resolve(fetchIcyMetadata(res.headers.location));
                }
                const icyMetaInt = parseInt(res.headers['icy-metaint'], 10);
                if (!icyMetaInt || isNaN(icyMetaInt)) {
                    res.destroy();
                    return resolve(null);
                }
                let byteCount = 0;
                let metaLength = 0;
                let metaBuffer = Buffer.alloc(0);
                let readingMeta = false;

                res.on('data', (chunk) => {
                    if (!readingMeta) {
                        byteCount += chunk.length;
                        if (byteCount >= icyMetaInt) {
                            readingMeta = true;
                            const metaLenIndex = chunk.length - (byteCount - icyMetaInt);
                            if (metaLenIndex < chunk.length) {
                                metaLength = chunk[metaLenIndex] * 16;
                                if (metaLength > 0) {
                                    metaBuffer = Buffer.concat([metaBuffer, chunk.slice(metaLenIndex + 1)]);
                                } else {
                                    res.destroy();
                                    return resolve(null);
                                }
                            }
                        }
                    } else {
                        metaBuffer = Buffer.concat([metaBuffer, chunk]);
                    }

                    if (readingMeta && metaBuffer.length >= metaLength) {
                        res.destroy();
                        const metaStr = metaBuffer.slice(0, metaLength).toString('utf8');
                        const match = metaStr.match(/StreamTitle='([^']*)'/i);
                        const title = match ? match[1].trim() : null;
                        return resolve(title);
                    }
                });

                res.on('error', () => { res.destroy(); resolve(null); });
                setTimeout(() => { res.destroy(); resolve(null); }, 3500);
            });
            req.on('error', () => resolve(null));
            req.setTimeout(3500, () => { req.destroy(); resolve(null); });
        } catch(e) {
            resolve(null);
        }
    });
}

app.get('/api/radio/now-playing', async (req, res) => {
    const { streamUrl, id } = req.query;
    if (!streamUrl && !id) {
        return res.status(400).json({ error: 'Falta streamUrl o id' });
    }

    const cacheKey = id || streamUrl;
    const cached = radioNowPlayingCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 15000)) {
        return res.json({ nowPlaying: cached.title, cached: true });
    }

    let title = null;
    if (streamUrl) {
        title = await fetchIcyMetadata(streamUrl);
    }
    
    if (title) {
        title = title.replace(/\s*-\s*$/, '').trim();
    }

    // Límite de tamaño para evitar memory leak en sesiones largas
    if (radioNowPlayingCache.size >= 100) {
        radioNowPlayingCache.delete(radioNowPlayingCache.keys().next().value);
    }
    radioNowPlayingCache.set(cacheKey, { title, timestamp: Date.now() });
    res.json({ nowPlaying: title, cached: false });
});


// ==========================================================================
// 💾 Grabar Desfase Permanente de Letras / Subtítulos
// ==========================================================================
app.post('/api/lyrics/save-offset', blockInPublicMode, (req, res) => {
    try {
        const { artist, title, rawTitle, offsetSec, lyrics, lyricsArray, isInstrumental } = req.body;
        if (!artist || !title) {
            return res.status(400).json({ error: 'Faltan parámetros requeridos (artist, title)' });
        }

        const incomingLyrics = lyrics || lyricsArray;
        let updatedLyrics = null;

        if (isInstrumental) {
            updatedLyrics = [{ instrumental: true, text: 'Pista Instrumental' }];
        } else if (incomingLyrics && Array.isArray(incomingLyrics) && incomingLyrics.length > 0) {
            // El cliente ya calculó las marcas de tiempo exactas finales deseadas
            updatedLyrics = incomingLyrics.map((l, idx) => {
                let sec = 0;
                if (typeof l.seconds === 'number') sec = l.seconds;
                else if (l.time) {
                    const parts = l.time.split(':');
                    sec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
                }
                const newSec = Math.max(0, parseFloat(sec.toFixed(2)));
                const mins = Math.floor(newSec / 60);
                const secs = Math.floor(newSec % 60);
                return {
                    text: l.text || '',
                    translation: l.translation || '',
                    seconds: newSec,
                    time: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
                };
            });
        } else {
            const effectiveOffset = (typeof offsetSec === 'number') ? offsetSec : 0;
            let sourceLyrics = findLyricsForTrack(artist, title);
            if (!sourceLyrics && rawTitle) sourceLyrics = findLyricsForTrack(artist, rawTitle);
            if (!sourceLyrics) {
                return res.status(404).json({ error: 'No se encontraron letras en la base de datos para esta canción' });
            }

            updatedLyrics = sourceLyrics.map(l => {
                let currSec = 0;
                if (typeof l.seconds === 'number') currSec = l.seconds;
                else if (l.time) {
                    const parts = l.time.split(':');
                    currSec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
                }
                const newSec = Math.max(0, parseFloat((currSec - effectiveOffset).toFixed(2)));
                const mins = Math.floor(newSec / 60);
                const secs = Math.floor(newSec % 60);
                return {
                    text: l.text || '',
                    translation: l.translation || '',
                    seconds: newSec,
                    time: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
                };
            });
        }

        const cleanT = cleanTrackTitle(title);
        const danceT = cleanDanceTrackTitle(cleanT);
        const cleanRaw = rawTitle ? cleanTrackTitle(rawTitle) : cleanT;
        const primArtist = getArtistTokens(artist)[0] || artist;
        const normTarget = `${artist}${cleanT}`.toLowerCase().replace(/[^a-z0-9]/g, '');
        const normDanceTarget = `${primArtist}${danceT}`.toLowerCase().replace(/[^a-z0-9]/g, '');
        const normRawTarget = rawTitle ? `${artist}${cleanRaw}`.toLowerCase().replace(/[^a-z0-9]/g, '') : normTarget;

        // 1. Guardar en todas las variantes directas
        const directKeys = [
            `${artist} - ${title}`,
            `${artist} - ${cleanT}`,
            `${artist} - ${danceT}`,
            `${primArtist} - ${cleanT}`,
            `${primArtist} - ${danceT}`,
            cleanT,
            danceT,
            `${artist} ${cleanT}`,
            title
        ];
        if (rawTitle) {
            directKeys.push(`${artist} - ${rawTitle}`, `${artist} - ${cleanRaw}`, cleanRaw, `${artist} ${cleanRaw}`, rawTitle);
        }

        directKeys.forEach(k => {
            if (k) cachedLyricsDb[k] = updatedLyrics;
        });

        // 2. Buscar y actualizar cualquier clave coincidente por normalización en la BD
        for (const k of Object.keys(cachedLyricsDb)) {
            const normK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (fuzzyNormKeyMatches(normK, normTarget) || fuzzyNormKeyMatches(normK, normDanceTarget) || fuzzyNormKeyMatches(normK, normRawTarget)) {
                cachedLyricsDb[k] = updatedLyrics;
            }
        }

        // 3. Responder de inmediato con las letras actualizadas
        res.json({ success: true, lyrics: updatedLyrics, isInstrumental: Boolean(isInstrumental) });
        console.log(`💾 [LYRICS SYNC] Sincronización guardada al instante para ${artist} - ${title}${isInstrumental ? ' (INSTRUMENTAL)' : ''}`);

        // 4. Persistir a disco
        saveLyricsDbDebounced();
    } catch(err) {
        console.error('Error en /api/lyrics/save-offset:', err);
        res.status(500).json({ error: err.message });
    }
});


// ==========================================================================
// 🔄 Rotar y Escoger Otra Versión de Subtítulos (LRCLIB)
// ==========================================================================
let lyricsCycleMap = {};
// Caché de candidatos de subtítulos en memoria: permite rotar instantáneamente (0ms) sin depender de internet en cada clic
const lyricsCandidatesCache = new Map(); // cycleKey -> { timestamp, candidates }
const LYRICS_CACHE_TTL = 30 * 60 * 1000; // 30 minutos

app.post('/api/lyrics/cycle-version', blockInPublicMode, async (req, res) => {
    try {
        const { artist, title } = req.body;
        if (!artist || !title) {
            return res.status(400).json({ error: 'Faltan parámetros artist y title' });
        }

        const cleanT = cleanTrackTitle(title);
        const danceCleanT = cleanDanceTrackTitle(cleanT);
        const artists = getArtistTokens(artist);
        const primArtist = artists[0] || artist;
        const cycleKey = `${artist} - ${cleanT}`.toLowerCase();
        const normArtist = cleanTrackKey(artist);
        const normArtistTokens = artists.map(a => cleanTrackKey(a)).filter(Boolean);

        let allCandidates = [];

        // 1. Reutilizar candidatos en memoria si ya se buscaron recientemente (rotación instantánea sin error de red)
        const cachedEntry = lyricsCandidatesCache.get(cycleKey);
        if (cachedEntry && (Date.now() - cachedEntry.timestamp < LYRICS_CACHE_TTL) && cachedEntry.candidates.length > 0) {
            allCandidates = cachedEntry.candidates;
        }

        // 2. Si no están en caché, consultar a LRCLIB con cascada multicandidato
        if (allCandidates.length === 0) {
            const seenLrc = new Set();
            const searchTerms = [
                `${primArtist} ${danceCleanT}`,
                `${artist} ${danceCleanT}`,
                `${primArtist} ${cleanT}`,
                `${artist} ${cleanT}`,
                `${cleanT} ${primArtist}`,
                `${artist} ${title}`
            ];
            if (artists.length > 1 && artists[1]) {
                searchTerms.push(`${artists[1]} ${danceCleanT}`);
            }

            for (const term of searchTerms) {
                try {
                    const url = `https://lrclib.net/api/search?q=${encodeURIComponent(term)}`;
                    const response = await fetchLrclib(url, 7000);
                    if (response && response.ok) {
                        const data = await response.json();
                        if (Array.isArray(data)) {
                            for (const item of data) {
                                if (!item.syncedLyrics || item.syncedLyrics.trim().length < 20) continue;

                                // Filtro: Verificar que el resultado pertenezca al artista o sus colaboradores
                                const itemArtist = cleanTrackKey(item.artistName || '');
                                const isSameArtist = normArtistTokens.some(tok => itemArtist.includes(tok) || tok.includes(itemArtist)) ||
                                    fuzzyNormKeyMatches(itemArtist, normArtist) ||
                                    normArtist.split(' ').some(w => w.length > 3 && itemArtist.includes(w));

                                if (!isSameArtist) continue;

                                const firstLine = item.syncedLyrics.split('\n')[0].trim();
                                const sig = `${item.duration || 0}_${firstLine}`;
                                if (!seenLrc.has(sig)) {
                                    seenLrc.add(sig);
                                    allCandidates.push(item);
                                }
                            }
                        }
                    }
                } catch(e) {
                    console.warn(`[LYRICS CYCLE] Error consultando término "${term}":`, e.message);
                }

                // Si ya conseguimos al menos 5 candidatos válidos, no demorar más tiempo haciendo más consultas de red
                if (allCandidates.length >= 5) break;
            }

            if (allCandidates.length > 0) {
                lyricsCandidatesCache.set(cycleKey, { timestamp: Date.now(), candidates: allCandidates });
            }
        }

        if (allCandidates.length === 0) {
            return res.json({
                success: false,
                candidatesCount: 0,
                error: 'No se encontraron versiones alternativas de subtítulos sincronizados en la base de datos.'
            });
        }

        const currentIdx = lyricsCycleMap[cycleKey] || 0;
        const chosenCandidate = allCandidates[currentIdx % allCandidates.length];
        lyricsCycleMap[cycleKey] = currentIdx + 1;

        let parsedLyrics = parseLrc(chosenCandidate.syncedLyrics);
        if (!parsedLyrics || parsedLyrics.length === 0) {
            return res.status(500).json({ error: 'Error procesando los subtítulos seleccionados' });
        }

        // Traducir subtítulos al español por lotes (con tolerancia a fallos)
        try {
            parsedLyrics = await translateLyricsBatch(parsedLyrics);
        } catch (transErr) {
            console.warn('[LYRICS CYCLE] Aviso traduciendo subtítulos:', transErr.message);
        }

        // Guardar en la base de datos de subtítulos permanente
        cachedLyricsDb[`${artist} - ${title}`] = parsedLyrics;
        cachedLyricsDb[`${artist} - ${cleanT}`] = parsedLyrics;
        cachedLyricsDb[cleanT] = parsedLyrics;
        cachedLyricsDb[title] = parsedLyrics;

        try {
            saveLyricsDbDebounced();
        } catch(e) {
            console.error('Error escribiendo en LYRICS_DB_PATH:', e.message);
        }

        // Calcular duración del último subtítulo
        const lastLine = parsedLyrics[parsedLyrics.length - 1];
        let subsDurSec = 0;
        if (lastLine) {
            if (typeof lastLine.seconds === 'number') subsDurSec = lastLine.seconds;
            else if (lastLine.time) {
                const parts = lastLine.time.split(':');
                subsDurSec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
            }
        }
        const mins = Math.floor(subsDurSec / 60);
        const secs = Math.floor(subsDurSec % 60);
        const formattedSubsDur = `${mins}:${secs.toString().padStart(2, '0')}`;

        console.log(`[LYRICS CYCLE] Versión alternativa ${(currentIdx % allCandidates.length) + 1}/${allCandidates.length} aplicada para ${artist} - ${cleanT} (Duración subtítulos: ${formattedSubsDur})`);

        res.json({
            success: true,
            lyrics: parsedLyrics,
            candidateIndex: (currentIdx % allCandidates.length) + 1,
            totalCandidates: allCandidates.length,
            subsDuration: formattedSubsDur,
            subsDurationSec: subsDurSec,
            trackName: chosenCandidate.trackName,
            duration: chosenCandidate.duration
        });
    } catch(err) {
        console.error('Error en /api/lyrics/cycle-version:', err);
        res.status(500).json({ error: err.message });
    }
});


// ==========================================================================
// 🔄 Reemplazar pista por Versión Limpia Oficial de Estudio
// ==========================================================================

function resolveYtDlpBin() {
    if (process.platform === 'linux') return '/usr/local/bin/yt-dlp';
    const localExe = path.join(__dirname, 'bin', 'yt-dlp.exe');
    if (fs.existsSync(localExe)) return `"${localExe}"`;
    const omenExe = 'D:\\03_Trabajo\\Musica\\bin\\yt-dlp.exe';
    if (fs.existsSync(omenExe)) return `"${omenExe}"`;
    const userProfile = process.env.USERPROFILE || '';
    const spotdlExe = path.join(userProfile, '.spotdl', 'yt-dlp.exe');
    if (fs.existsSync(spotdlExe)) return `"${spotdlExe}"`;
    return 'yt-dlp';
}

function resolveFfmpegDir() {
    if (process.platform === 'linux') return '/usr/bin';
    const binDir = path.join(__dirname, 'bin');
    if (fs.existsSync(path.join(binDir, 'ffmpeg.exe'))) return binDir;
    const omenBin = 'D:\\03_Trabajo\\Musica\\bin';
    if (fs.existsSync(path.join(omenBin, 'ffmpeg.exe'))) return omenBin;
    const userProfile = process.env.USERPROFILE || '';
    const spotdlDir = path.join(userProfile, '.spotdl');
    if (fs.existsSync(path.join(spotdlDir, 'ffmpeg.exe'))) return spotdlDir;
    return binDir;
}

function getYtDlpCookiesArg() {
    const candidates = [
        path.join(__dirname, 'bin', 'cookies.txt'),
        path.join(__dirname, 'cookies.txt'),
        '/mnt/d/03_Trabajo/Musica/bin/cookies.txt',
        '/mnt/d/03_Trabajo/Musica/cookies.txt',
        '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\bin\\cookies.txt',
        '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\cookies.txt'
    ];
    let cookieArg = '';
    for (const c of candidates) {
        try {
            if (fs.existsSync(c)) {
                cookieArg = `--cookies "${c}"`;
                break;
            }
        } catch(e) {}
    }
    return `--js-runtimes node ${cookieArg}`.trim();
}

function resolveYtDlpBinPath() {
    return resolveYtDlpBin().replace(/^"|"$/g, '');
}

function getYtDlpBaseArgs() {
    const args = ['--js-runtimes', 'node'];
    const candidates = [
        path.join(__dirname, 'bin', 'cookies.txt'),
        path.join(__dirname, 'cookies.txt'),
        '/mnt/d/03_Trabajo/Musica/bin/cookies.txt',
        '/mnt/d/03_Trabajo/Musica/cookies.txt',
        '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\bin\\cookies.txt',
        '\\\\100.95.0.24\\omen D\\03_Trabajo\\Musica\\cookies.txt'
    ];
    for (const c of candidates) {
        try {
            if (fs.existsSync(c)) {
                args.push('--cookies', c);
                break;
            }
        } catch(e) {}
    }
    return args;
}

let versionCycleIndex = {};
const discardedVersionsStore = {};

function addDiscardedVersion(artist, title, urlOrId) {
    if (!artist || !title || !urlOrId) return;
    const k = `${cleanTrackKey(artist)}_${cleanTrackKey(title)}`;
    if (!discardedVersionsStore[k]) discardedVersionsStore[k] = new Set();
    discardedVersionsStore[k].add(String(urlOrId).trim());
}

function isVersionDiscarded(artist, title, urlOrId) {
    if (!artist || !title || !urlOrId) return false;
    const k = `${cleanTrackKey(artist)}_${cleanTrackKey(title)}`;
    return discardedVersionsStore[k] ? discardedVersionsStore[k].has(String(urlOrId).trim()) : false;
}

let activeCleanVersion = {}; // TrackKey -> URL actual para saber cuál descartar si el usuario pulsa "Versión" de nuevo
const activeCleanAudioJobs = new Map(); // TrackKey -> Promise en vuelo para evitar duplicar descargas al hacer múltiples clics

async function downloadFromOnlineConverter(youtubeUrl, outputPath) {
    // loader.to ha quedado obsoleto / bloqueado tras pasarela de pago.
    // Se devuelve false de inmediato para que yt-dlp local tome el control directo sin demoras.
    return false;
}

app.post('/api/track/replace-clean-audio', blockInPublicMode, async (req, res) => {
    let jobKey = null;
    try {
        let { artist, title, category, discardCurrent } = req.body;
        if (!artist || !title) {
            return res.status(400).json({ error: 'Faltan parámetros requeridos (artist, title)' });
        }
        artist = sanitizeArtistTitleInput(artist);
        title = sanitizeArtistTitleInput(title);
        if (!artist || !title) {
            return res.status(400).json({ error: 'artist/title inválidos tras el saneado' });
        }

        const cleanT = cleanTrackTitle(title);
        jobKey = `${cleanTrackKey(artist)}_${cleanTrackKey(cleanT)}`;

        // Si ya hay una búsqueda/descarga en curso para esta pista, engancharse a la misma Promise en vez de saturar el servidor
        if (activeCleanAudioJobs.has(jobKey)) {
            console.log(`[CLEAN DOWNLOAD] ⏳ Ya existe una descarga en curso para ${artist} - ${cleanT}. Esperando al proceso activo...`);
            try {
                const sharedResult = await activeCleanAudioJobs.get(jobKey);
                return res.json(sharedResult);
            } catch(sharedErr) {
                return res.status(500).json({ error: sharedErr.message || 'Error en descarga activa' });
            }
        }

        const targetCategory = resolveTrackCategory(artist, cleanT, category);
        const targetFolder = path.join(OMEN_MUSIC_DIR, targetCategory);
        
        if (!fs.existsSync(targetFolder)) {
            try { fs.mkdirSync(targetFolder, { recursive: true }); } catch(e){}
        }

        let targetFileName = `${artist} - ${title}.mp3`;
        let targetFilePath = path.join(targetFolder, targetFileName);

        // Si el cliente envía la URL del audio que está sonando actualmente, priorizar ese archivo exacto
        let matchedByAudioUrl = false;
        if (req.body.audioUrl) {
            try {
                const u = new URL(req.body.audioUrl, 'http://localhost');
                const relFile = path.basename(decodeURIComponent(u.pathname));
                if (relFile && fs.existsSync(path.join(targetFolder, relFile))) {
                    targetFileName = relFile;
                    targetFilePath = path.join(targetFolder, relFile);
                    matchedByAudioUrl = true;
                    console.log(`[CLEAN DOWNLOAD] 🎯 Archivo objetivo prioritario desde audioUrl reproductor: "${relFile}"`);
                }
            } catch(e){}
        }

        // Si ya existe un archivo con nombre similar en la carpeta (ej. sin paréntesis o caracteres especiales), reutilizar su nombre exacto
        if (!matchedByAudioUrl && !fs.existsSync(targetFilePath) && fs.existsSync(targetFolder)) {
            const files = fs.readdirSync(targetFolder);
            const wantedNorm = cleanTrackKey(artist) + '_' + cleanTrackKey(cleanT);
            const wantedTKey = cleanTrackKey(cleanT);
            const wantedArtistKey = cleanTrackKey(artist.split(/[,&]/)[0]);
            const matchFile = files.find(f => {
                if (!f.toLowerCase().endsWith('.mp3')) return false;
                const fBase = f.replace(/\.mp3$/i, '');
                const fNorm = cleanTrackKey(fBase);
                return fuzzyTrackFileMatches(fNorm, wantedNorm, wantedTKey, wantedArtistKey);
            });
            if (matchFile) {
                targetFileName = matchFile;
                targetFilePath = path.join(targetFolder, matchFile);
                console.log(`[CLEAN DOWNLOAD] Archivo existente detectado en disco para sobrescribir: "${matchFile}"`);
            }
        }
        const tempOutput = path.join(__dirname, 'data', `temp_clean_${Date.now()}.mp3`);

        const ytdlpBin = resolveYtDlpBin();
        const ffmpegDir = resolveFfmpegDir();

        console.log(`[CLEAN DOWNLOAD] Buscando versión limpia y exacta de estudio para: ${artist} - ${cleanT}`);

        const trackCycleKey = jobKey;

        // Si se solicita cambio de versión, descartar de inmediato la versión activa anterior
        if (discardCurrent && activeCleanVersion[trackCycleKey]) {
            const oldVersion = activeCleanVersion[trackCycleKey];
            addDiscardedVersion(artist, cleanT, oldVersion);
            console.log(`[CLEAN DOWNLOAD] 🗑️ Descartada versión anterior por petición del usuario: ${oldVersion}`);
        }

        // 1. Obtener duración esperada oficial de estudio (en segundos) con máxima fidelidad
        let expectedDurationSec = null;

        // PRIORIDAD 1: Duración explícita enviada por el cliente (ej. modificada en el modal o enviada desde la app)
        if (req.body.expectedDurationSec && !isNaN(req.body.expectedDurationSec) && Number(req.body.expectedDurationSec) > 20) {
            expectedDurationSec = Math.round(Number(req.body.expectedDurationSec));
            console.log(`[CLEAN DOWNLOAD] 🎯 Prioridad cliente: Duración esperada = ${expectedDurationSec}s (${Math.floor(expectedDurationSec/60)}:${(expectedDurationSec%60).toString().padStart(2, '0')})`);
        }

        // PRIORIDAD 2: Metadatos locales de la pista
        if (!expectedDurationSec) {
            const meta = getTrackMetadata(artist, title);
            if (meta && meta.durationMs && meta.durationMs > 20000) {
                expectedDurationSec = Math.round(meta.durationMs / 1000);
            }
        }

        // PRIORIDAD 3: Consulta en iTunes si no tenemos duración registrada
        if (!expectedDurationSec || isNaN(expectedDurationSec)) {
            try {
                const mainArtist = artist.split(/[,&]/)[0].trim();
                const itunesRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(mainArtist + ' ' + cleanT)}&entity=song&limit=5`, { signal: AbortSignal.timeout(3500) });
                if (itunesRes.ok) {
                    const itunesData = await itunesRes.json();
                    if (itunesData.results && itunesData.results.length > 0) {
                        const match = itunesData.results[0];
                        if (match && match.trackTimeMillis) {
                            expectedDurationSec = Math.round(match.trackTimeMillis / 1000);
                        }
                    }
                }
            } catch(e) {}
        }
        if (!expectedDurationSec || isNaN(expectedDurationSec)) {
            const lyrics = findLyricsForTrack(artist, title);
            if (lyrics && Array.isArray(lyrics) && lyrics.length > 0) {
                const lastLine = lyrics[lyrics.length - 1];
                if (lastLine) {
                    let sec = 0;
                    if (typeof lastLine.seconds === 'number') sec = lastLine.seconds;
                    else if (lastLine.time) {
                        const p = lastLine.time.split(':');
                        sec = parseInt(p[0], 10) * 60 + parseFloat(p[1] || 0);
                    }
                    if (sec > 60) expectedDurationSec = Math.round(sec);
                }
            }
        }

        console.log(`[CLEAN DOWNLOAD] Duración oficial esperada: ${expectedDurationSec ? expectedDurationSec + 's (' + Math.floor(expectedDurationSec/60) + ':' + (expectedDurationSec%60).toString().padStart(2, '0') + ')' : 'No especificada'}`);

        // 2. Buscar candidatos en YouTube con coincidencia limpia de estudio
        const effectiveNormCat = (targetCategory || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const isSpanishOrLatin = effectiveNormCat.includes('espanol') || effectiveNormCat.includes('latina');
        const primaryKw = isSpanishOrLatin ? 'letra' : 'lyrics';
        const secondaryKw = isSpanishOrLatin ? 'lyrics' : 'letra';
        const mainArtist = artist.split(/[,&]/)[0].trim();

        console.log(`[CLEAN DOWNLOAD] Lista: "${targetCategory}" -> Prioridad de búsqueda: "${primaryKw}" (secundaria: "${secondaryKw}")`);

        // Búsquedas optimizadas (8 resultados en vez de 20 para agilizar drásticamente la respuesta)
        const searchQueries = [
            `ytsearch8:${mainArtist} ${cleanT} ${primaryKw}`,
            `ytsearch8:${mainArtist} ${cleanT} audio`,
            `ytsearch8:${mainArtist} ${cleanT}`
        ];

        let bestCandidate = null;
        let allValidCandidates = [];
        const seenUrls = new Set();
        const MAX_DURATION_DIFF = 18; // Tolerancia de ±18 segundos para acomodar silencios de pista y outros oficiales

        for (const q of searchQueries) {
            try {
                const cookiesArg = getYtDlpCookiesArg();
                const dumpCmd = `${ytdlpBin} ${cookiesArg} --dump-json --flat-playlist "${q}"`.replace(/\s+/g, " ");
                const dumpOutput = await new Promise((resolve) => {
                    execWithTreeKill(dumpCmd, { maxBuffer: 10 * 1024 * 1024, timeout: 12000, windowsHide: true }, (err, stdout) => {
                        resolve(stdout || '');
                    });
                });

                if (!dumpOutput) continue;

                const lines = dumpOutput.trim().split('\n');

                for (const line of lines) {
                    try {
                        const item = JSON.parse(line);
                        const candUrl = item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : null);
                        if (!candUrl || seenUrls.has(candUrl)) continue;

                        const dur = item.duration;
                        if (!dur || dur < 50) continue;

                        const itemTitle = (item.title || '').toLowerCase();
                        const itemUploader = (item.uploader || '').toLowerCase();

                        // Ignorar teasers, previews, trailers, snippets
                        if (/preview|teaser|trailer|snippet|recortada|short/i.test(itemTitle)) continue;

                        // FILTRO ESTRICTO ANTI-COVERS Y ANTI-HOMENAJES: Si la pista original no es cover/homenaje, descartarlos
                        const isCoverOrTribute = /\b(cover|acoustic cover|guitar cover|piano cover|metal cover|rock cover|tribute|tributo|homenaje|karaoke|fan made|parody|parodia|versi[oó]n ac[uú]stica|acustico|acustica|directo|en vivo|live|concierto|gira|festival|sinf[oó]nico|acapella|a\s*capella)\b/i.test(itemTitle)
                                     || /\b(cover|karaoke|tribute|homenaje|acapella)\b/i.test(itemUploader);
                        if (isCoverOrTribute && !/cover|tribute|homenaje|live|directo/i.test(title)) {
                            continue;
                        }

                        // Descartar remixes, mashups, slowed, sped up si el tema original no los tiene
                        const isRemix = /\b(remix|bootleg|mashup|sped up|slowed|nightcore|chopped|reverb|club mix|extended mix|radio edit|dj\s*edit|edit\s*intro|intro\s*simple|\bbpm\b|private mix)\b/i.test(itemTitle) || /\b(dvj|djtato|dj\s+[a-z]+)\b/i.test(itemUploader);
                        if (isRemix && !/remix|club|extended/i.test(title)) {
                            continue;
                        }

                        // Descartar si el candidato ya fue descartado / blacklisteado para esta pista
                        if (isVersionDiscarded(artist, cleanT, candUrl) || (item.id && isVersionDiscarded(artist, cleanT, String(item.id)))) {
                            continue;
                        }

                        // Comprobar diferencia con duración esperada (MÁXIMO ±10 SEGUNDOS ESTRICTOS)
                        let diff = 0;
                        if (expectedDurationSec) {
                            diff = Math.abs(dur - expectedDurationSec);
                            if (diff > MAX_DURATION_DIFF) {
                                console.log(`[CLEAN DOWNLOAD] 🚫 Descartado por diferencia de duración: "${item.title}" (${dur}s vs esperada ${expectedDurationSec}s, diff=${diff}s > ${MAX_DURATION_DIFF}s)`);
                                continue;
                            }
                        }

                        seenUrls.add(candUrl);
                        allValidCandidates.push({
                            url: candUrl,
                            id: item.id,
                            duration: dur,
                            title: item.title,
                            uploader: item.uploader,
                            diff: diff
                        });
                    } catch(e) {}
                }

                // Si ya conseguimos al menos 3 candidatos válidos con duración cercana, detener la búsqueda para no demorar
                if (allValidCandidates.length >= 3 && allValidCandidates.some(c => c.diff <= 8)) break;
            } catch(e) {
                console.warn(`Aviso buscando con ${q}:`, e.message);
            }
        }

        // 3. Probar candidatos uno a uno en orden de mejor coincidencia
        let downloadedSuccess = false;
        let finalStats = null;

        if (allValidCandidates.length > 0) {
            allValidCandidates.sort((a, b) => {
                const aTitle = (a.title || '').toLowerCase();
                const bTitle = (b.title || '').toLowerCase();
                const aHasKw = aTitle.includes(primaryKw) ? 1 : 0;
                const bHasKw = bTitle.includes(primaryKw) ? 1 : 0;

                // Si la diferencia de duración es casi idéntica (<= 3s), preferir la versión con la palabra clave objetivo (letra / lyrics)
                if (Math.abs(a.diff - b.diff) <= 3 && aHasKw !== bHasKw) {
                    return bHasKw - aHasKw;
                }

                const aIsSc = a.url.includes('soundcloud.com') ? 1 : 0;
                const bIsSc = b.url.includes('soundcloud.com') ? 1 : 0;
                if (Math.abs(a.diff - b.diff) <= 3 && aIsSc !== bIsSc) {
                    return bIsSc - aIsSc;
                }
                return a.diff - b.diff;
            });

            console.log(`[CLEAN DOWNLOAD] Probando ${allValidCandidates.length} candidatos válidos no descartados...`);

            const candidatesToTest = allValidCandidates.slice(0, 3);
            for (let i = 0; i < candidatesToTest.length; i++) {
                const cand = candidatesToTest[i];
                console.log(`[CLEAN DOWNLOAD] Intentando candidato [${i + 1}/${candidatesToTest.length}]: "${cand.title}" (${cand.duration}s) de ${cand.uploader} -> ${cand.url}`);

                let candSuccess = false;

                // Descarga directa con yt-dlp local (rápida y fiable, timeout 35s)
                const cookiesArg = getYtDlpCookiesArg();
                const downloadCmd = `${ytdlpBin} ${cookiesArg} --ffmpeg-location "${ffmpegDir}" "${cand.url}" -x --audio-format mp3 --audio-quality 0 -o "${tempOutput}"`.replace(/\s+/g, " ");

                const result = await new Promise((resolve) => {
                    execWithTreeKill(downloadCmd, { timeout: 35000, windowsHide: true }, (err, stdout, stderr) => {
                        if (fs.existsSync(tempOutput)) {
                            try {
                                const stats = fs.statSync(tempOutput);
                                if (stats.size >= 900000) {
                                    return resolve({ success: true, stats });
                                } else {
                                    try { fs.unlinkSync(tempOutput); } catch(e){}
                                }
                            } catch(e) {}
                        }
                        resolve({ success: false });
                    });
                });
                if (result.success) candSuccess = true;

                if (candSuccess && fs.existsSync(tempOutput)) {
                    const stats = fs.statSync(tempOutput);
                    if (stats.size >= 900000) {
                        downloadedSuccess = true;
                        finalStats = stats;
                        bestCandidate = cand;
                        activeCleanVersion[trackCycleKey] = cand.url;
                        break;
                    }
                }

                addDiscardedVersion(artist, cleanT, cand.url);
                console.warn(`⚠️ Candidato "${cand.title}" falló o bloqueado por DRM. Descartado y probando siguiente...`);
            }
        }

        // [DESCARGAS Y SPOTIFY EN SEGUNDO PLANO DESACTIVADOS POR RENDIMIENTO]

        // 5. Si ningún candidato se pudo descargar,
        // verificar si existe una versión videoclip con intro en la biblioteca y recortar la intro automáticamente
        if (!downloadedSuccess) {
            const possibleVideoFiles = [
                path.join(targetFolder, `${artist} - ${title}.mp3`),
                path.join(targetFolder, `${artist.replace(',', '')} - ${title}.mp3`),
                path.join(targetFolder, `${artist} - ${cleanT}.mp3`)
            ];

            for (const pFile of possibleVideoFiles) {
                if (fs.existsSync(pFile) && expectedDurationSec) {
                    try {
                        const checkFfmpeg = fs.existsSync(path.join(binDir, 'ffmpeg.exe')) ? `"${path.join(binDir, 'ffmpeg.exe')}"` : 'ffmpeg';
                        const durProbe = await new Promise((resolve) => {
                            execWithTreeKill(`${checkFfmpeg} -i "${pFile}" 2>&1`, { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
                                const out = (stdout || '') + (stderr || '');
                                const m = out.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
                                if (m) {
                                    const totalSec = parseInt(m[1], 10)*3600 + parseInt(m[2], 10)*60 + parseFloat(m[3]);
                                    resolve(totalSec);
                                } else resolve(null);
                            });
                        });

                        if (durProbe && durProbe > (expectedDurationSec + 25)) {
                            // Tiene una intro hablada o de videoclip significativa. Calcular inicio de la música
                            const introOffsetSec = Math.max(0, durProbe - expectedDurationSec - 6);
                            console.log(`[CLEAN AUTOCUT] Detectada pista con intro de videoclip (${durProbe}s vs ${expectedDurationSec}s de estudio). Recortando intro desde segundo ${introOffsetSec}s...`);

                            const cutCmd = `${checkFfmpeg} -ss ${introOffsetSec} -t ${expectedDurationSec + 3} -i "${pFile}" -c copy "${tempOutput}" -y`;
                            const cutOk = await new Promise((resolve) => {
                                execWithTreeKill(cutCmd, { timeout: 10000, windowsHide: true }, (err) => {
                                    if (fs.existsSync(tempOutput) && fs.statSync(tempOutput).size >= 900000) {
                                        resolve(true);
                                    } else resolve(false);
                                });
                            });

                            if (cutOk) {
                                downloadedSuccess = true;
                                finalStats = fs.statSync(tempOutput);
                                bestCandidate = { title: `${artist} - ${cleanT} (Versión de estudio recortada sin intro)`, duration: expectedDurationSec };
                                break;
                            }
                        }
                    } catch(e) {}
                }
            }
        }

        if (!downloadedSuccess || !finalStats) {
            return res.status(404).json({ error: 'No se encontraron más versiones viables disponibles (todas descartadas o con bloqueo DRM).' });
        }

        try {
            fs.copyFileSync(tempOutput, targetFilePath);
            fs.unlinkSync(tempOutput);
            console.log(`✅ [CLEAN DOWNLOAD] Pista reemplazada con éxito (${finalStats.size} bytes) en: ${targetFilePath}`);

            // Restablecer retardo a 0.0s y sincronizar letras limpias
            try {
                const lrcurl = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(cleanT)}`;
                const lrcres = await fetchLrclib(lrcurl, 8000);
                if (lrcres && lrcres.ok) {
                    const lrcdata = await lrcres.json();
                    if (lrcdata.syncedLyrics) {
                        let freshLyrics = parseLrc(lrcdata.syncedLyrics);
                        if (freshLyrics) {
                            freshLyrics = await translateLyricsBatch(freshLyrics);
                            cachedLyricsDb[`${artist} - ${title}`] = freshLyrics;
                            cachedLyricsDb[`${artist} - ${cleanT}`] = freshLyrics;
                            cachedLyricsDb[cleanT] = freshLyrics;
                            saveLyricsDbDebounced();
                            console.log(`✅ Letras sincronizadas restablecidas automáticamente a 0.0s para ${artist} - ${cleanT}`);
                        }
                    }
                }
            } catch(e) {}

            invalidateAudioCache();
            const relUrl = `/media-music/${encodeURIComponent(targetCategory)}/${encodeURIComponent(targetFileName)}`;
            return res.json({
                success: true,
                size: finalStats.size,
                candidate: bestCandidate,
                versionDesc: bestCandidate.title || 'Versión de estudio',
                relUrl: relUrl
            });
        } catch (copyErr) {
            return res.status(500).json({ error: 'Error guardando archivo reemplazado: ' + copyErr.message });
        }
    } catch(e) {
        console.error('Error en replace-clean-audio:', e);
        res.status(500).json({ error: e.message });
    } finally {
        if (jobKey) activeCleanAudioJobs.delete(jobKey);
    }
});

// ==========================================================================
// 📻 DESCUBRIDOR DE ÉXITOS MULTI-LISTA & RADAR DE EMISORAS NACIONALES
// ==========================================================================

const RECOMMENDATIONS_DISMISSED_FILE = path.join(__dirname, 'data', 'recommendations_dismissed.json');
const RETRO_DISMISSED_FILE = path.join(__dirname, 'data', 'retro_hits_dismissed.json');
let cachedDismissedRecommendations = null;

function loadDismissedRecommendations() {
    if (cachedDismissedRecommendations) return cachedDismissedRecommendations;
    cachedDismissedRecommendations = {};
    if (fs.existsSync(RETRO_DISMISSED_FILE)) {
        try {
            Object.assign(cachedDismissedRecommendations, JSON.parse(fs.readFileSync(RETRO_DISMISSED_FILE, 'utf8')));
        } catch(e){}
    }
    if (fs.existsSync(RECOMMENDATIONS_DISMISSED_FILE)) {
        try {
            Object.assign(cachedDismissedRecommendations, JSON.parse(fs.readFileSync(RECOMMENDATIONS_DISMISSED_FILE, 'utf8')));
        } catch(e){}
    }
    return cachedDismissedRecommendations;
}

function writeJsonAtomic(filePath, data) {
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data || {}, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
}

function saveDismissedRecommendations() {
    try {
        writeJsonAtomic(RECOMMENDATIONS_DISMISSED_FILE, cachedDismissedRecommendations);
    } catch(e) {
        console.error('Error guardando recommendations_dismissed.json:', e.message);
    }
}

// 📻 SEGUIMIENTO DE ROTACIÓN / AIRPLAY DE EMISORAS (Frecuencia semanal)
const RADIO_AIRPLAY_FILE = path.join(__dirname, 'data', 'radio_airplay_history.json');
let cachedAirplayHistory = null;

function loadAirplayHistory() {
    if (cachedAirplayHistory) return cachedAirplayHistory;
    cachedAirplayHistory = {};
    if (fs.existsSync(RADIO_AIRPLAY_FILE)) {
        try {
            cachedAirplayHistory = JSON.parse(fs.readFileSync(RADIO_AIRPLAY_FILE, 'utf8'));
        } catch(e){}
    }
    return cachedAirplayHistory;
}

function saveAirplayHistory() {
    try {
        writeJsonAtomic(RADIO_AIRPLAY_FILE, cachedAirplayHistory);
    } catch(e) {
        console.error('Error guardando radio_airplay_history.json:', e.message);
    }
}

function recordRadioPlays(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return;
    const history = loadAirplayHistory();
    const now = Date.now();
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    let modified = false;

    for (const tr of tracks) {
        if (!isValidRadioSong(tr.artist, tr.title)) continue;
        const cleanArt = normalizeSearchText(tr.artist);
        const cleanTit = normalizeSearchText(cleanSongTitle(tr.title));
        if (!cleanArt || !cleanTit) continue;
        const k = `${cleanArt}_${cleanTit}`;
        const playTime = tr.timestamp || now;

        if (!history[k]) {
            history[k] = {
                artist: tr.artist,
                title: tr.title,
                stations: tr.stationId ? [tr.stationId] : [],
                plays: [playTime],
                playCount7d: 1,
                firstSeen: new Date(playTime).toISOString(),
                lastSeen: new Date(playTime).toISOString()
            };
            modified = true;
        } else {
            const item = history[k];
            // Purga de emisiones de hace más de 7 días
            item.plays = (item.plays || []).filter(ts => (now - ts) < SEVEN_DAYS_MS);
            // Deduplicación en la misma emisora dentro de 40 minutos para no duplicar la misma canción en antena
            const isDuplicate = item.plays.some(ts => Math.abs(ts - playTime) < 2400000);
            if (!isDuplicate) {
                item.plays.push(playTime);
                if (tr.stationId && !item.stations.includes(tr.stationId)) {
                    item.stations.push(tr.stationId);
                }
                item.playCount7d = item.plays.length;
                item.lastSeen = new Date(playTime).toISOString();
                modified = true;
            }
        }
    }

    if (modified) {
        saveAirplayHistory();
    }
}

function getTrackAirplayInfo(artist, title) {
    const history = loadAirplayHistory();
    const cleanArt = normalizeSearchText(artist);
    const cleanTit = normalizeSearchText(cleanSongTitle(title));
    const k = `${cleanArt}_${cleanTit}`;

    let item = history[k];
    if (!item) {
        const cleanT = cleanTit;
        const tokens = getArtistTokens(artist);
        for (const [key, val] of Object.entries(history)) {
            const vTit = normalizeSearchText(cleanSongTitle(val.title || ''));
            if (vTit === cleanT) {
                const vTokens = getArtistTokens(val.artist || '');
                if (tokens.some(t => vTokens.includes(t)) || tokens.length === 0 || vTokens.length === 0) {
                    item = val;
                    break;
                }
            }
        }
    }

    const count = item ? (item.playCount7d || (item.plays ? item.plays.length : 1)) : 1;
    let level = 'light';
    if (count >= 5) level = 'heavy';
    else if (count >= 2) level = 'medium';

    return {
        playCount: count,
        level,
        stations: item ? item.stations : []
    };
}

async function autoCollectRadioAirplayInBackground() {
    try {
        console.log("📻 [AIRPLAY TRACKER] Muestreando emisiones de todas las emisoras para calcular rotación...");
        const allScans = Object.values(RADAR_STATIONS_CONFIG).map(async (st) => {
            let list = [];
            try {
                if (st.type === 'triton') {
                    list = await scanTritonStation(st.mount);
                } else if (st.type === 'myradio') {
                    list = await scanMyRadioOnline(st.myRadioSlug);
                } else if (st.type === 'orb_url') {
                    list = await scanOnlineRadioBoxUrl(st.orbUrl);
                } else if (st.type === 'icecast') {
                    list = await scanIcecastStation(st.icecastUrl);
                } else if (st.type === 'emisora') {
                    list = await scanMyRadioOnline(st.emisoraSlug || st.myRadioSlug);
                    if (!list || list.length === 0) list = await scanEmisoraOrg(st.emisoraSlug);
                } else if (st.type === 'hybrid') {
                    const [orb, myr] = await Promise.allSettled([
                        scanOnlineRadioBox(st.orbSlug),
                        scanMyRadioOnline(st.myRadioSlug || st.emisoraSlug)
                    ]);
                    list = (orb.status === 'fulfilled' ? orb.value : []).concat(myr.status === 'fulfilled' ? myr.value : []);
                }
            } catch(e) {}
            return list.map(item => ({ ...item, stationId: st.id, stationName: st.name }));
        });

        const results = await Promise.allSettled(allScans);
        let collected = [];
        for (const r of results) {
            if (r.status === 'fulfilled' && Array.isArray(r.value)) {
                collected = collected.concat(r.value);
            }
        }
        if (collected.length > 0) {
            recordRadioPlays(collected);
            console.log(`📻 [AIRPLAY TRACKER] Historial actualizado: ${collected.length} emisiones procesadas.`);
        }
    } catch(e) {
        console.error("Error en autoCollectRadioAirplayInBackground:", e.message);
    }
}

function getRecommendationDismissedKey(artist, title) {
    const cleanArt = normalizeSearchText(artist);
    const cleanTit = normalizeSearchText(cleanSongTitle(title));
    return `${cleanArt}_${cleanTit}`;
}

function isRecommendationDismissed(artist, title) {
    const d = loadDismissedRecommendations();
    const k = getRecommendationDismissedKey(artist, title);
    if (d[k]) return true;

    const cleanTit = normalizeSearchText(cleanSongTitle(title));
    if (!cleanTit || cleanTit.length < 2) return false;
    const tokens = getArtistTokens(artist);
    const fullArt = normalizeSearchText(artist);

    for (const [key, item] of Object.entries(d)) {
        const itemTit = normalizeSearchText(cleanSongTitle(item.title || ''));
        if (!itemTit || itemTit.length < 2) continue;

        // Coincidencia de títulos exacta o si uno contiene al otro
        const titleMatches = (itemTit === cleanTit) || 
            (cleanTit.length >= 4 && itemTit.length >= 4 && (cleanTit.includes(itemTit) || itemTit.includes(cleanTit)));

        if (titleMatches) {
            const itemFullArt = normalizeSearchText(item.artist || '');
            if (fullArt && itemFullArt) {
                if (fullArt === itemFullArt) return true;
                if (fullArt.length >= 4 && itemFullArt.length >= 4 && (fullArt.includes(itemFullArt) || itemFullArt.includes(fullArt))) {
                    return true;
                }
            }

            const itemTokens = getArtistTokens(item.artist || '');
            if (tokens.length === 0 || itemTokens.length === 0) return true;
            
            // Comprobación de tokens cruzada con inclusión parcial
            for (const t of tokens) {
                for (const it of itemTokens) {
                    if (t === it || (t.length >= 3 && it.length >= 3 && (t.includes(it) || it.includes(t)))) {
                        return true;
                    }
                }
            }
        }
    }
    return false;
}

function normalizeSearchText(str) {
    if (!str) return '';
    return str.toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '');
}

function cleanSongTitle(rawTitle) {
    if (!rawTitle) return '';
    return rawTitle
        .replace(/\s*[\(\[]\s*(19\d\d|20\d\d)\s*[\)\]]/gi, '')
        .replace(/\s*[\(\[][^)]]*(feat\.?|featuring|with|version|remaster|remastered|edit|mix|live|en vivo|directo|album|single|radio|soundtrack|bso|ost|video|oficial|official|audio|lyric|lyrics|letra|clip|hd|4k|exclusivo|estreno|full|extended|original)[^)]]*[\)\]]/gi, '')
        .replace(/\s*-\s*.*(version|remaster|edit|mix|live|directo|remix|video|oficial|official|audio|lyric|lyrics|letra|clip|extended).*/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function getArtistTokens(rawArtist) {
    if (!rawArtist) return [];
    const parts = rawArtist.split(/[,&\/\\;]|\b(?:feat\.?|ft\.?|featuring|with|y|and)\b/i);
    const tokens = [];
    for (const p of parts) {
        const clean = normalizeSearchText(p);
        if (clean.length >= 2) tokens.push(clean);
    }
    const full = normalizeSearchText(rawArtist);
    if (full.length >= 2 && !tokens.includes(full)) tokens.push(full);
    return tokens;
}

// 📦 Catálogo Global de Colección (Caché con TTL de 60s)
let cachedGlobalCollectionIndex = null;
let lastCollectionIndexTime = 0;

function invalidateCollectionIndex() {
    cachedGlobalCollectionIndex = null;
    lastCollectionIndexTime = 0;
    invalidateAudioCache();
}

function getGlobalCollectionIndex() {
    const now = Date.now();
    if (cachedGlobalCollectionIndex && (now - lastCollectionIndexTime < 60000)) {
        return cachedGlobalCollectionIndex;
    }

    const rawSet = new Set();
    const structured = [];

    // 1. Archivos reales en disco en todas las carpetas
    try {
        const audioMap = scanAudioFiles();
        for (const [baseName, item] of audioMap.entries()) {
            rawSet.add(baseName);
            const cleanBase = normalizeSearchText(item.fileName.replace(/\.[^.]+$/, ''));
            if (cleanBase) rawSet.add(cleanBase);

            const parts = item.fileName.replace(/\.[^.]+$/, '').split('-');
            if (parts.length >= 2) {
                const art = parts[0].trim();
                const tit = parts.slice(1).join('-').trim();
                structured.push({
                    artistTokens: getArtistTokens(art),
                    cleanTitle: normalizeSearchText(cleanSongTitle(tit)),
                    rawFile: cleanBase
                });
            } else {
                structured.push({
                    artistTokens: [],
                    cleanTitle: cleanBase,
                    rawFile: cleanBase
                });
            }
        }
    } catch(e) {
        console.error("Error escaneando disco para colección global:", e.message);
    }

    // 2. Caché de playlists de Spotify (tracks_cache.json)
    if (fs.existsSync(OMEN_CACHE_PATH)) {
        try {
            const cache = JSON.parse(fs.readFileSync(OMEN_CACHE_PATH, 'utf8'));
            for (const [plName, tracks] of Object.entries(cache)) {
                if (Array.isArray(tracks)) {
                    for (const item of tracks) {
                        if (Array.isArray(item) && item.length >= 2) {
                            const [art, tit] = item;
                            const ca = normalizeSearchText(art);
                            const ct = normalizeSearchText(cleanSongTitle(tit));
                            if (ca && ct) {
                                rawSet.add(ca + ct);
                                rawSet.add(ct + ca);
                                structured.push({
                                    artistTokens: getArtistTokens(art),
                                    cleanTitle: ct,
                                    rawFile: ca + ct
                                });
                            }
                        }
                    }
                }
            }
        } catch(e) {
            console.error("Error leyendo tracks_cache.json para colección:", e.message);
        }
    }

    // 3. Metadata Cache
    try {
        if (!metadataCache || Object.keys(metadataCache).length === 0) loadMetadataCache();
        for (const k of Object.keys(metadataCache)) {
            const normK = normalizeSearchText(k);
            if (normK) rawSet.add(normK);
        }
    } catch(e){}

    cachedGlobalCollectionIndex = { rawSet, structured };
    lastCollectionIndexTime = now;
    return cachedGlobalCollectionIndex;
}

function isSongInCollection(artist, title) {
    const index = getGlobalCollectionIndex();
    const cleanT = normalizeSearchText(cleanSongTitle(title));
    if (!cleanT || cleanT.length < 2) return false;

    const artistTokens = getArtistTokens(artist);

    // 1. Coincidencia rápida en rawSet (con cada token de artista)
    for (const artToken of artistTokens) {
        if (index.rawSet.has(artToken + cleanT) || index.rawSet.has(cleanT + artToken)) {
            return true;
        }
    }

    // 2. Búsqueda estructurada
    for (const item of index.structured) {
        let titleMatches = (item.cleanTitle === cleanT);
        if (!titleMatches && cleanT.length >= 4 && item.cleanTitle.length >= 4) {
            titleMatches = (item.cleanTitle.includes(cleanT) || cleanT.includes(item.cleanTitle));
        }

        if (titleMatches) {
            for (const inToken of artistTokens) {
                for (const colToken of item.artistTokens) {
                    if (inToken === colToken || 
                        (inToken.length >= 3 && colToken.length >= 3 && (inToken.includes(colToken) || colToken.includes(inToken)))) {
                        return true;
                    }
                }
            }

            if (item.rawFile && item.rawFile.includes(cleanT)) {
                for (const inToken of artistTokens) {
                    if (item.rawFile.includes(inToken)) return true;
                }
            }
        }
    }

    return false;
}

// 📚 Catálogos de Éxitos por Lista
const PLAYLIST_CATALOG_FILES = {
    'Música viejuna': path.join(__dirname, 'data', 'spanish_retro_hits.json'),
    'Siglo XXI': path.join(__dirname, 'data', 'siglo_xxi_hits.json'),
    'Dance': path.join(__dirname, 'data', 'dance_hits.json'),
    'Española': path.join(__dirname, 'data', 'espanola_hits.json'),
    'Música latina': path.join(__dirname, 'data', 'musica_latina_hits.json')
};

const cachedPlaylistsCatalogs = {};

function loadPlaylistHits(playlistName) {
    const norm = normalizePlaylistKey(playlistName);
    if (cachedPlaylistsCatalogs[norm]) return cachedPlaylistsCatalogs[norm];

    const filePath = PLAYLIST_CATALOG_FILES[norm] || PLAYLIST_CATALOG_FILES['Música viejuna'];
    if (fs.existsSync(filePath)) {
        try {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            cachedPlaylistsCatalogs[norm] = data;
            return data;
        } catch(e) {
            console.error(`Error cargando catálogo para ${norm}:`, e.message);
        }
    }
    return [];
}

// 📻 Configuración del Radar de Emisoras
const RADAR_STATIONS_CONFIG = {
    // Música viejuna
    'LOS40_CLASSIC': { id: 'LOS40_CLASSIC', name: 'LOS40 Classic', genre: 'Música viejuna', type: 'triton', mount: 'LOS40_CLASSIC' },
    'ROCKFM': { id: 'ROCKFM', name: 'Rock FM', genre: 'Música viejuna', type: 'myradio', myRadioSlug: 'rock-fm' },
    'KISSFM': { id: 'KISSFM', name: 'Kiss FM', genre: 'Música viejuna', type: 'myradio', myRadioSlug: 'kiss-fm' },
    // Siglo XXI
    'LOS40': { id: 'LOS40', name: 'LOS40', genre: 'Siglo XXI', type: 'triton', mount: 'LOS40' },
    'HITFM': { id: 'HITFM', name: 'Hit FM', genre: 'Siglo XXI', type: 'myradio', myRadioSlug: 'hit-fm' },
    'CADENA100': { id: 'CADENA100', name: 'Cadena 100', genre: 'Siglo XXI', type: 'myradio', myRadioSlug: 'cadena-100' },
    // Dance (100% enfocado en Dance 90s, Eurodance, Remember y Trance 2000s)
    'LOCA_REMEMBER': { id: 'LOCA_REMEMBER', name: 'Loca Remember', genre: 'Dance', type: 'icecast', icecastUrl: 'http://s02.fjperezdj.com:8035/status-json.xsl' },
    'SUNSHINE_90S': { id: 'SUNSHINE_90S', name: 'Sunshine Live 90er', genre: 'Dance', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/de/sunshinelive90er/playlist/' },
    'SUNSHINE_CLASSICS': { id: 'SUNSHINE_CLASSICS', name: 'Sunshine Live Classics 2000s', genre: 'Dance', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/de/sunshineliveclassics/playlist/' },
    'NOSTALGIE_DANCE90': { id: 'NOSTALGIE_DANCE90', name: 'Nostalgie Dance 90', genre: 'Dance', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/be/nostalgiedance90/playlist/' },
    'DANCE_UK': { id: 'DANCE_UK', name: 'Dance UK Classics', genre: 'Dance', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/uk/danceuk/playlist/' },
    // Española
    'CADENADIAL': { id: 'CADENADIAL', name: 'Cadena Dial', genre: 'Española', type: 'triton', mount: 'CADENADIAL' },
    'RADIOLE': { id: 'RADIOLE', name: 'Radiolé', genre: 'Española', type: 'triton', mount: 'RADIOLE' },
    'CADENA100_ESP': { id: 'CADENA100_ESP', name: 'Cadena 100', genre: 'Española', type: 'myradio', myRadioSlug: 'cadena-100' },
    // Música latina (Bachata, Merengue, Salsa, Tropical)
    'BACHATA_RADIO': { id: 'BACHATA_RADIO', name: 'Bachata Radio', genre: 'Música latina', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/us/bachata/playlist/' },
    'SALSA_RADIO': { id: 'SALSA_RADIO', name: 'Tropical Salsa', genre: 'Música latina', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/us/tropical100salsa/playlist/' },
    'MERENGUE_RADIO': { id: 'MERENGUE_RADIO', name: 'Tropical Merengue', genre: 'Música latina', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/us/tropical100merengue/playlist/' },
    'LATINA_104': { id: 'LATINA_104', name: 'Latina 104', genre: 'Música latina', type: 'orb_url', orbUrl: 'https://onlineradiobox.com/do/latina104/playlist/' }
};

const PLAYLIST_RADAR_MAP = {
    'Música viejuna': ['LOS40_CLASSIC', 'ROCKFM', 'KISSFM'],
    'Siglo XXI': ['LOS40', 'HITFM', 'CADENA100'],
    'Dance': ['LOCA_REMEMBER', 'SUNSHINE_90S', 'SUNSHINE_CLASSICS', 'NOSTALGIE_DANCE90', 'DANCE_UK'],
    'Española': ['CADENADIAL', 'RADIOLE', 'CADENA100_ESP'],
    'Música latina': ['BACHATA_RADIO', 'SALSA_RADIO', 'MERENGUE_RADIO', 'LATINA_104']
};

// Validador estricto de canciones reales de radio (filtra programas, IDs y cuñas)
function isValidRadioSong(artist, title) {
    if (!artist || !title) return false;
    const art = artist.trim();
    const tit = title.trim();
    if (art.length < 2 || tit.length < 2) return false;

    // 1. Descartar si el artista es sólo números o códigos de emisión (ej: '7504', '2', '12', '9012')
    if (/^\d+$/.test(art) || !/[a-zA-ZáéíóúÁÉÍÓÚñÑ]/.test(art)) return false;

    // 2. Descartar si el título es sólo números o códigos
    if (/^\d+$/.test(tit)) return false;

    const artL = art.toLowerCase();
    const titL = tit.toLowerCase();

    // 3. Descartar cuñas publicitarias, menciones web y boletines
    const promoKeywords = [
        'www.', '.com', '.es', 'http', 'https', 'entra en', 'publicidad',
        'sintoniza', 'boletin', 'boletín', 'noticias', 'podcast', 'descarga',
        'dial baladas', 'redes sociales', 'app oficial', 'whatsapp', 'teléfono',
        'servicios informativos', 'sintonizanos'
    ];
    if (promoKeywords.some(w => artL.includes(w) || titL.includes(w))) return false;

    // 4. Descartar nombres de programas de radio y jingles conocidos
    const radioPrograms = [
        'climax', 'clímax', 'del 40 al 1', 'dial tal cual', 'olé mi gente', 'ole mi gente',
        'anda ya', 'atrevete', 'atrévete', 'wls', 'cabecera', 'identificador', 'jingle',
        'morning box', 'el gallo maximo', 'los40 dance club', 'formula dial', 'fórmula dial',
        'we love sound', 'sesion especial', 'sesión especial', 'radio formula', 'radio fórmula'
    ];
    if (radioPrograms.some(p => titL === p || artL === p || titL.startsWith(p + ' ') || titL.endsWith(' ' + p) || titL.startsWith(p + ':') || titL.startsWith(p + ' -'))) {
        return false;
    }

    return true;
}

// Escaneador Triton Digital (Prisa)
async function scanTritonStation(mountName) {
    const tritonUrl = `https://np.tritondigital.com/public/nowplaying?mountName=${mountName}&numberToFetch=50`;
    const res = await fetch(tritonUrl, { signal: AbortSignal.timeout(4500) });
    if (!res.ok) return [];

    const xmlText = await res.text();
    function getXmlProp(block, propName) {
        const startTag = `<property name="${propName}"><![CDATA[`;
        const endTag = ']]></property>';
        const sIdx = block.indexOf(startTag);
        if (sIdx === -1) return '';
        const eIdx = block.indexOf(endTag, sIdx + startTag.length);
        if (eIdx === -1) return '';
        return block.substring(sIdx + startTag.length, eIdx).trim();
    }

    const items = [];
    const blocks = xmlText.split('</nowplaying-info>');
    for (const block of blocks) {
        if (!block.includes('<nowplaying-info')) continue;
        const title = getXmlProp(block, 'cue_title');
        const artist = getXmlProp(block, 'track_artist_name');
        const album = getXmlProp(block, 'track_album_name');
        const coverUrl = getXmlProp(block, 'track_cover_url');
        const timestamp = getXmlProp(block, 'cue_time_start');

        if (isValidRadioSong(artist, title)) {
            items.push({
                artist,
                title,
                album,
                coverUrl: coverUrl || null,
                timestamp: timestamp ? parseInt(timestamp, 10) : null
            });
        }
    }
    return items;
}

// Escaneador MyRadioOnline.es (en tiempo real para Hit FM, Cadena 100, Kiss FM, Rock FM, Flaix FM)
async function scanMyRadioOnline(slug) {
    try {
        const url = `https://myradioonline.es/${slug}/listas`;
        const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) return [];
        const html = await res.text();
        const items = [];
        const regex = /<span[^>]*itemprop="byArtist"[^>]*>([^<]+)<\/span>\s*-\s*<span[^>]*itemprop="name"[^>]*>([^<]+)<\/span>/gi;
        const matches = [...html.matchAll(regex)];

        const now = Date.now();
        matches.forEach((m, idx) => {
            const artist = m[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").trim();
            const title = m[2].replace(/&amp;/g, '&').replace(/&#39;/g, "'").trim();
            if (isValidRadioSong(artist, title)) {
                items.push({
                    artist,
                    title,
                    album: null,
                    coverUrl: null,
                    timestamp: now - (idx * 3.5 * 60 * 1000)
                });
            }
        });
        return items;
    } catch(e) {
        console.warn(`[RADIO SCAN] Error en MyRadioOnline (${slug}):`, e.message);
        return [];
    }
}

// Escaneador OnlineRadioBox por URL completa (Bachata, Salsa, Merengue, etc.)
async function scanOnlineRadioBoxUrl(fullUrl) {
    try {
        const res = await fetch(fullUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) return [];
        const html = await res.text();
        const items = [];
        const blocks = html.split('class="track_history_item"');
        const now = Date.now();
        for (let i = 1; i < blocks.length; i++) {
            const b = blocks[i].slice(0, 1000);
            const m = b.match(/class="ajax">([^<]+)<\/a>/);
            if (m) {
                const raw = m[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").trim();
                const parts = raw.split(' - ');
                if (parts.length >= 2) {
                    const artist = parts[0].trim();
                    const title = parts.slice(1).join(' - ').trim();
                    if (isValidRadioSong(artist, title)) {
                        items.push({
                            artist,
                            title,
                            album: null,
                            coverUrl: null,
                            timestamp: now - ((i - 1) * 4 * 60 * 1000)
                        });
                    }
                }
            }
        }
        return items;
    } catch(e) {
        console.warn(`[RADIO SCAN] Error en OnlineRadioBox:`, e.message);
        return [];
    }
}

// Escaneador Emisora.org.es (ACRCloud Live feed para Kiss FM, Hit FM, Loca FM, Cadena 100, Rock FM)
async function scanEmisoraOrg(slug) {
    try {
        const url = `https://emisora.org.es/${slug}/`;
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(4500) });
        if (!res.ok) return [];
        const html = await res.text();

        const items = [];
        const blocks = html.split('class="playlist__item"');
        for (let i = 1; i < blocks.length; i++) {
            const b = blocks[i].slice(0, 1500);
            const mTitle = b.match(/title="([^"]+)"/);
            if (!mTitle) continue;
            const raw = mTitle[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").trim();
            const mImg = b.match(/class="playlist__img"[^>]*src="([^"]+)"/);
            const coverUrl = (mImg && !mImg[1].includes('default')) ? mImg[1] : null;
            const parts = raw.split(' - ');
            if (parts.length >= 2) {
                const artist = parts[0].trim();
                const title = parts.slice(1).join(' - ').trim();
                if (isValidRadioSong(artist, title) && !artist.toLowerCase().includes('rockfm') && !title.toLowerCase().includes('rockfm')) {
                    items.push({ artist, title, album: null, coverUrl, timestamp: null });
                }
            }
        }
        // Canción actual en vivo
        const curBlock = (html.split('data-playlist-current-song')[1] || '').slice(0, 1500);
        if (curBlock) {
            const mSong = curBlock.match(/<a [^>]*>([^<]+)<\/a>/);
            const mArt = curBlock.match(/class="playlist__artist-name">([^<]+)<\/span>/);
            if (mSong && mArt) {
                const artist = mArt[1].trim();
                const title = mSong[1].trim();
                if (artist && title) {
                    items.unshift({ artist, title, album: null, coverUrl: null, timestamp: Date.now() });
                }
            }
        }
        return items;
    } catch(e) {
        return [];
    }
}

// Escaneador OnlineRadioBox (Rock FM, Cadena Dial, LOS40 Classic, etc.)
async function scanOnlineRadioBox(slug) {
    try {
        const url = `https://onlineradiobox.com/es/${slug}/playlist/`;
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(4500) });
        if (!res.ok) return [];
        const html = await res.text();
        const items = [];
        const blocks = html.split('class="track_history_item"');
        for (let i = 1; i < blocks.length; i++) {
            const b = blocks[i].slice(0, 1000);
            const m = b.match(/class="ajax">([^<]+)<\/a>/);
            if (m) {
                const raw = m[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").trim();
                const parts = raw.split(' - ');
                if (parts.length >= 2) {
                    const artist = parts[0].trim();
                    const title = parts.slice(1).join(' - ').trim();
                    if (isValidRadioSong(artist, title)) {
                        items.push({ artist, title, album: null, coverUrl: null, timestamp: null });
                    }
                }
            }
        }
        return items;
    } catch(e) {
        return [];
    }
}

// Escaneador Icecast en tiempo real (Loca FM Remember y derivados)
async function scanIcecastStation(url) {
    try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3500) });
        if (!res.ok) return [];
        const data = await res.json();
        const src = data.icestats ? (Array.isArray(data.icestats.source) ? data.icestats.source[0] : data.icestats.source) : null;
        if (!src) return [];
        const rawTitle = (src.yp_currently_playing || src.title || '').trim();
        if (!rawTitle) return [];

        let artist = '';
        let title = '';
        if (rawTitle.includes(' - ')) {
            const parts = rawTitle.split(' - ');
            artist = parts[0].trim();
            title = parts.slice(1).join(' - ').trim();
        } else {
            try {
                const dzRes = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(rawTitle)}&limit=1`, { signal: AbortSignal.timeout(2500) });
                if (dzRes.ok) {
                    const d = await dzRes.json();
                    if (d.data && d.data.length > 0) {
                        artist = d.data[0].artist ? d.data[0].artist.name : '';
                        title = d.data[0].title || rawTitle;
                    }
                }
            } catch(e) {}
            if (!artist) {
                artist = 'Loca Remember';
                title = rawTitle;
            }
        }

        if (isValidRadioSong(artist, title)) {
            return [{
                artist,
                title,
                album: null,
                coverUrl: null,
                timestamp: Date.now()
            }];
        }
        return [];
    } catch(e) {
        return [];
    }
}

// Handlers de Controladores Reutilizables
function handleRecommendationsCatalog(req, res) {
    try {
        const playlist = normalizePlaylistKey(req.query.playlist || 'Música viejuna');
        const hits = loadPlaylistHits(playlist);
        const { year, filter } = req.query;

        const yearsStats = {};
        let totalHits = 0;
        let totalOwned = 0;
        let totalDismissed = 0;

        const enrichedHits = hits.map(h => {
            const owned = isSongInCollection(h.artist, h.title);
            const dismissed = isRecommendationDismissed(h.artist, h.title);

            if (dismissed) totalDismissed++;
            if (owned) totalOwned++;
            totalHits++;

            if (h.year) {
                if (!yearsStats[h.year]) {
                    yearsStats[h.year] = { year: h.year, total: 0, owned: 0, missing: 0, percentage: 0 };
                }
                yearsStats[h.year].total++;
                if (owned) yearsStats[h.year].owned++;
                else if (!dismissed) yearsStats[h.year].missing++;
            }

            return {
                ...h,
                playlist,
                isOwned: owned,
                isDismissed: dismissed
            };
        });

        Object.values(yearsStats).forEach(s => {
            s.percentage = s.total > 0 ? Math.round((s.owned / s.total) * 100) : 0;
        });

        let filteredHits = enrichedHits;
        if (year && parseInt(year, 10)) {
            const yNum = parseInt(year, 10);
            filteredHits = filteredHits.filter(h => h.year === yNum);
        }
        if (filter === 'missing') {
            filteredHits = filteredHits.filter(h => !h.isOwned && !h.isDismissed);
        } else if (filter === 'owned') {
            filteredHits = filteredHits.filter(h => h.isOwned);
        } else if (filter === 'dismissed') {
            filteredHits = filteredHits.filter(h => h.isDismissed);
        }

        const effectiveMissing = Math.max(0, totalHits - totalOwned - totalDismissed);

        res.json({
            playlist,
            summary: {
                totalHits,
                totalOwned,
                totalDismissed,
                totalMissing: effectiveMissing,
                globalPercentage: totalHits > 0 ? Math.round((totalOwned / totalHits) * 100) : 0
            },
            yearsStats: Object.values(yearsStats).sort((a,b) => a.year - b.year),
            hits: filteredHits
        });
    } catch(e) {
        console.error('Error en /api/recommendations/catalog:', e.message);
        res.status(500).json({ error: e.message });
    }
}

const RADAR_SCAN_CACHE_TTL_MS = 3 * 60 * 1000;
const radarStationScanCache = new Map(); // stationId -> { ts, items }

async function handleRecommendationsRadioRadar(req, res) {
    try {
        const playlist = normalizePlaylistKey(req.query.playlist || 'Música viejuna');
        const stationParam = (req.query.station || 'ALL').toUpperCase();
        const forceRefresh = req.query.force === '1' || req.query.force === 'true';

        const availableStationKeys = PLAYLIST_RADAR_MAP[playlist] || PLAYLIST_RADAR_MAP['Música viejuna'];
        const stationsToScan = [];

        if (stationParam !== 'ALL' && RADAR_STATIONS_CONFIG[stationParam]) {
            stationsToScan.push(RADAR_STATIONS_CONFIG[stationParam]);
        } else {
            for (const key of availableStationKeys) {
                if (RADAR_STATIONS_CONFIG[key]) stationsToScan.push(RADAR_STATIONS_CONFIG[key]);
            }
        }

        let liveScansCount = 0;
        const scanPromises = stationsToScan.map(async (st) => {
            if (!forceRefresh && radarStationScanCache.has(st.id)) {
                const cached = radarStationScanCache.get(st.id);
                if (cached && (Date.now() - cached.ts) < RADAR_SCAN_CACHE_TTL_MS) {
                    return cached.items;
                }
            }
            liveScansCount++;
            let list = [];
            try {
                if (st.type === 'triton') {
                    list = await scanTritonStation(st.mount);
                } else if (st.type === 'myradio') {
                    list = await scanMyRadioOnline(st.myRadioSlug);
                } else if (st.type === 'orb_url') {
                    list = await scanOnlineRadioBoxUrl(st.orbUrl);
                } else if (st.type === 'icecast') {
                    list = await scanIcecastStation(st.icecastUrl);
                } else if (st.type === 'emisora') {
                    list = await scanMyRadioOnline(st.emisoraSlug || st.myRadioSlug);
                    if (!list || list.length === 0) list = await scanEmisoraOrg(st.emisoraSlug);
                } else if (st.type === 'hybrid') {
                    const [orb, myr] = await Promise.allSettled([
                        scanOnlineRadioBox(st.orbSlug),
                        scanMyRadioOnline(st.myRadioSlug || st.emisoraSlug)
                    ]);
                    list = (orb.status === 'fulfilled' ? orb.value : []).concat(myr.status === 'fulfilled' ? myr.value : []);
                }
            } catch(e) {}
            const mapped = list.map(item => ({ ...item, stationId: st.id, stationName: st.name }));
            radarStationScanCache.set(st.id, { ts: Date.now(), items: mapped });
            return mapped;
        });

        const results = await Promise.allSettled(scanPromises);
        let allTracks = [];
        for (const r of results) {
            if (r.status === 'fulfilled' && Array.isArray(r.value)) {
                allTracks = allTracks.concat(r.value);
            }
        }

        // 1. Registrar primero las emisiones en el historial persistente
        if (liveScansCount > 0) recordRadioPlays(allTracks);

        // 2. Contabilizar repeticiones directas en el lote escaneado actual
        const batchSongCounts = {};
        for (const it of allTracks) {
            if (!isValidRadioSong(it.artist, it.title)) continue;
            const cleanArt = normalizeSearchText(it.artist);
            const cleanTit = normalizeSearchText(cleanSongTitle(it.title));
            if (!cleanArt || !cleanTit) continue;
            const k = `${cleanArt}_${cleanTit}`;
            batchSongCounts[k] = (batchSongCounts[k] || 0) + 1;
        }

        const unique = [];
        const seen = new Set();
        for (const it of allTracks) {
            if (!isValidRadioSong(it.artist, it.title)) continue;
            const cleanArt = normalizeSearchText(it.artist);
            const cleanTit = normalizeSearchText(cleanSongTitle(it.title));
            if (!cleanArt || !cleanTit) continue;
            const k = `${cleanArt}_${cleanTit}`;
            if (!seen.has(k)) {
                seen.add(k);
                // Si la canción ha sido omitida por el usuario, no mostrarla en el radar
                if (isRecommendationDismissed(it.artist, it.title)) {
                    continue;
                }
                const isOwned = isSongInCollection(it.artist, it.title);
                // Si la canción ya está en la colección del usuario, descartarla del radar
                if (isOwned) {
                    continue;
                }
                const airplay = getTrackAirplayInfo(it.artist, it.title);
                // El número de repeticiones es el máximo entre el historial semanal y las repeticiones del lote
                const playCount = Math.max(airplay.playCount || 1, batchSongCounts[k] || 1);
                let rotationLevel = 'light';
                if (playCount >= 5) rotationLevel = 'heavy';
                else if (playCount >= 2) rotationLevel = 'medium';

                unique.push({
                    ...it,
                    playlist,
                    isOwned,
                    playCount,
                    rotationLevel
                });
            }
        }

        // 3. Incorporar también canciones del histórico semanal que no hayan sonado en el último lote
        const weeklyHistory = loadAirplayHistory();
        const nowMs = Date.now();
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

        for (const [hKey, item] of Object.entries(weeklyHistory)) {
            if (!item || !item.artist || !item.title) continue;
            if (!isValidRadioSong(item.artist, item.title)) continue;
            const cleanArt = normalizeSearchText(item.artist);
            const cleanTit = normalizeSearchText(cleanSongTitle(item.title));
            if (!cleanArt || !cleanTit) continue;
            const k = `${cleanArt}_${cleanTit}`;
            if (seen.has(k)) continue;

            // Filtrar por emisoras de esta playlist (y por emisora concreta si no es ALL)
            const itemStations = Array.isArray(item.stations) ? item.stations : [];
            if (stationParam !== 'ALL') {
                if (!itemStations.includes(stationParam)) continue;
            } else {
                const matchesPlaylistStations = availableStationKeys.some(stKey => itemStations.includes(stKey));
                if (!matchesPlaylistStations) continue;
            }

            // Filtrar si el usuario la omitió o ya la tiene en su colección
            if (isRecommendationDismissed(item.artist, item.title)) continue;
            const isOwned = isSongInCollection(item.artist, item.title);
            if (isOwned) continue;

            // Calcular emisiones reales de los últimos 7 días
            const validRecentPlays = (item.plays || []).filter(ts => (nowMs - ts) <= SEVEN_DAYS_MS);
            const playCount = Math.max(item.playCount7d || 1, validRecentPlays.length, 1);
            if (playCount <= 0) continue;

            seen.add(k);
            let rotationLevel = 'light';
            if (playCount >= 5) rotationLevel = 'heavy';
            else if (playCount >= 2) rotationLevel = 'medium';

            const primaryStationId = (stationParam !== 'ALL' && itemStations.includes(stationParam))
                ? stationParam
                : (itemStations.find(st => availableStationKeys.includes(st)) || itemStations[0] || availableStationKeys[0]);
            const stationConf = RADAR_STATIONS_CONFIG[primaryStationId] || {};

            unique.push({
                artist: item.artist,
                title: item.title,
                stationId: primaryStationId,
                stationName: stationConf.name || primaryStationId,
                playlist,
                isOwned: false,
                playCount,
                rotationLevel,
                isFromWeeklyHistory: true
            });
        }

        // Contabilizar repeticiones y rotaciones por emisora (sobre el conjunto de la lista)
        const stationStats = {};
        for (const k of availableStationKeys) {
            stationStats[k] = {
                frequentCount: 0,
                totalPlays: 0,
                trackCount: 0,
                totalHistoryPlays: 0
            };
        }

        for (const t of unique) {
            if (t.stationId && stationStats[t.stationId]) {
                stationStats[t.stationId].trackCount++;
                const pc = t.playCount || 1;
                stationStats[t.stationId].totalPlays += pc;
                if (pc >= 2) {
                    stationStats[t.stationId].frequentCount++;
                }
            }
        }

        // Sumar también el volumen del historial acumulado de 7 días para cada emisora
        const history = loadAirplayHistory();
        for (const item of Object.values(history)) {
            if (item.stations && Array.isArray(item.stations)) {
                for (const stId of item.stations) {
                    if (stationStats[stId]) {
                        stationStats[stId].totalHistoryPlays += (item.playCount7d || 1);
                    }
                }
            }
        }

        // Ordenar canciones:
        // 1. Mayor número de repeticiones (Hit/rotación alta primero)
        // 2. Faltantes en colección primero
        // 3. Emisora con mayor volumen
        // 4. Momento de emisión más reciente
        unique.sort((a, b) => {
            const countA = a.playCount || 1;
            const countB = b.playCount || 1;
            if (countB !== countA) {
                return countB - countA;
            }
            if (a.isOwned !== b.isOwned) {
                return a.isOwned ? 1 : -1;
            }
            const stA = stationStats[a.stationId] ? stationStats[a.stationId].totalHistoryPlays : 0;
            const stB = stationStats[b.stationId] ? stationStats[b.stationId].totalHistoryPlays : 0;
            if (stB !== stA) {
                return stB - stA;
            }
            return (b.timestamp || 0) - (a.timestamp || 0);
        });

        const availableStations = availableStationKeys.map(k => {
            const st = stationStats[k] || { frequentCount: 0, totalPlays: 0, trackCount: 0, totalHistoryPlays: 0 };
            return {
                id: k,
                name: RADAR_STATIONS_CONFIG[k] ? RADAR_STATIONS_CONFIG[k].name : k,
                frequentCount: st.frequentCount,
                totalPlays: st.totalPlays,
                trackCount: st.trackCount,
                totalHistoryPlays: st.totalHistoryPlays
            };
        });

        // Colocar las emisoras ordenadas por número de repeticiones de mayor a menor
        availableStations.sort((a, b) => {
            if (b.frequentCount !== a.frequentCount) {
                return b.frequentCount - a.frequentCount;
            }
            if (b.totalHistoryPlays !== a.totalHistoryPlays) {
                return b.totalHistoryPlays - a.totalHistoryPlays;
            }
            return b.totalPlays - a.totalPlays;
        });

        // FILTRO ESTRICTO FINAL: Si el usuario eligió una emisora, devolver ÚNICAMENTE canciones de esa emisora
        let finalTracks = unique;
        if (stationParam !== 'ALL') {
            finalTracks = finalTracks.filter(t => t.stationId === stationParam);
        }
        // Doble filtro de seguridad: nunca devolver canciones omitidas ni ya poseídas
        finalTracks = finalTracks.filter(t => !isRecommendationDismissed(t.artist, t.title) && !isSongInCollection(t.artist, t.title));

        res.json({
            playlist,
            station: stationParam,
            availableStations,
            count: finalTracks.length,
            missingCount: finalTracks.filter(i => !i.isOwned).length,
            frequentCount: finalTracks.filter(i => !i.isOwned && (i.playCount || 1) >= 2).length,
            tracks: finalTracks
        });
    } catch(e) {
        console.error('Error en /api/recommendations/radio-radar:', e.message);
        res.status(500).json({ error: e.message });
    }
}

async function handleRecommendationsPreview(req, res) {
    try {
        const { artist, title } = req.query;
        if (!artist || !title) return res.status(400).json({ error: 'Falta artist o title' });

        const cleanT = cleanSongTitle(title);
        const query = encodeURIComponent(`${artist} ${cleanT}`);
        const itunesUrl = `https://itunes.apple.com/search?term=${query}&media=music&limit=5`;

        const response = await fetch(itunesUrl, { signal: AbortSignal.timeout(4000) });
        if (response.ok) {
            const data = await response.json();
            if (data.results && data.results.length > 0) {
                const cleanArt = artist.toLowerCase();
                const match = data.results.find(r => (r.artistName || '').toLowerCase().includes(cleanArt.split(/[,&]/)[0].trim())) || data.results[0];
                return res.json({
                    previewUrl: match.previewUrl || null,
                    artworkUrl: (match.artworkUrl100 || '').replace('100x100bb.jpg', '400x400bb.jpg'),
                    trackName: match.trackName,
                    artistName: match.artistName,
                    durationSec: match.trackTimeMillis ? Math.round(match.trackTimeMillis / 1000) : null,
                    releaseDate: match.releaseDate ? match.releaseDate.split('T')[0] : null
                });
            }
        }
        res.json({ previewUrl: null });
    } catch(e) {
        res.json({ previewUrl: null, error: e.message });
    }
}

async function handleRecommendationsDownload(req, res) {
    try {
        let { artist, title, playlist, expectedDurationSec } = req.body;
        if (!artist || !title) {
            return res.status(400).json({ error: 'Falta artist o title' });
        }
        artist = sanitizeArtistTitleInput(artist);
        title = sanitizeArtistTitleInput(title);
        if (!artist || !title) {
            return res.status(400).json({ error: 'artist/title inválidos tras el saneado' });
        }

        const targetPlaylist = normalizePlaylistKey(playlist || 'Música viejuna');
        const cleanT = cleanTrackTitle(title);
        const targetFolder = path.join(OMEN_MUSIC_DIR, targetPlaylist);
        if (!fs.existsSync(targetFolder)) {
            try { fs.mkdirSync(targetFolder, { recursive: true }); } catch(e){}
        }

        const targetFileName = `${artist} - ${cleanT}.mp3`;
        const targetFilePath = path.join(targetFolder, targetFileName);
        const tempOutput = path.join(__dirname, 'data', `temp_rec_${Date.now()}.mp3`);

        const ytdlpBin = resolveYtDlpBinPath();
        const baseArgs = getYtDlpBaseArgs();
        const ffmpegDir = resolveFfmpegDir();

        console.log(`[RECOMMENDATION DOWNLOAD] Añadiendo a [${targetPlaylist}]: ${artist} - ${cleanT}`);

        let expectedDur = expectedDurationSec || null;
        if (!expectedDur) {
            try {
                const itunesRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(artist + ' ' + cleanT)}&entity=song&limit=5`, { signal: AbortSignal.timeout(3500) });
                if (itunesRes.ok) {
                    const itunesData = await itunesRes.json();
                    if (itunesData.results && itunesData.results.length > 0) {
                        const match = itunesData.results.find(r => (r.artistName || '').toLowerCase().includes(artist.toLowerCase().split(/[,&]/)[0].trim())) || itunesData.results[0];
                        if (match && match.trackTimeMillis) {
                            expectedDur = Math.round(match.trackTimeMillis / 1000);
                        }
                    }
                }
            } catch(e) {}
        }

        const mainArtist = artist.split(/[,&]/)[0].trim();
        const searchQueries = [
            `scsearch20:${mainArtist} ${cleanT}`,
            `ytsearch20:${mainArtist} ${cleanT} lyrics`,
            `ytsearch20:${mainArtist} ${cleanT} audio`,
            `ytsearch20:${mainArtist} ${cleanT} letra`,
            `ytsearch20:${mainArtist} ${cleanT}`
        ];

        let validCandidates = [];
        const seenUrls = new Set();

        for (const q of searchQueries) {
            try {
                const dumpOutput = await new Promise((resolve) => {
                    execFileWithTreeKill(ytdlpBin, [...baseArgs, '--dump-json', '--flat-playlist', q], { maxBuffer: 10 * 1024 * 1024, timeout: 15000, windowsHide: true }, (err, stdout) => {
                        resolve(stdout || '');
                    });
                });

                if (!dumpOutput) continue;
                const lines = dumpOutput.trim().split('\n');

                for (const line of lines) {
                    try {
                        const item = JSON.parse(line);
                        const candUrl = item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : null);
                        if (!candUrl || seenUrls.has(candUrl)) continue;

                        const dur = item.duration;
                        if (!dur || dur < 50) continue;

                        const itemTitle = (item.title || '').toLowerCase();
                        const itemUploader = (item.uploader || '').toLowerCase();

                        if (/preview|teaser|trailer|snippet|recortada|short/i.test(itemTitle)) continue;

                        const isCoverOrTribute = /\b(cover|acoustic cover|guitar cover|piano cover|metal cover|rock cover|tribute|tributo|homenaje|karaoke|fan made|parody|parodia|versi[oó]n ac[uú]stica|acustico|acustica|directo|en vivo|live|concierto|gira|festival|sinf[oó]nico)\b/i.test(itemTitle)
                                     || /\b(cover|karaoke|tribute|homenaje)\b/i.test(itemUploader);
                        if (isCoverOrTribute && !/cover|tribute|homenaje|live|directo/i.test(title)) {
                            continue;
                        }

                        const isRemix = /\b(remix|bootleg|mashup|sped up|slowed|nightcore|chopped|reverb|club mix|extended mix|radio edit)\b/i.test(itemTitle);
                        if (isRemix && !/remix|club|extended/i.test(title)) {
                            continue;
                        }

                        let diff = 0;
                        if (expectedDur) {
                            diff = Math.abs(dur - expectedDur);
                            if (diff > 10) continue; // Descartar si supera ±10 segundos de la duración oficial
                        }

                        seenUrls.add(candUrl);
                        validCandidates.push({
                            id: item.id,
                            url: candUrl,
                            title: item.title,
                            duration: dur,
                            diff: diff
                        });
                    } catch(e) {}
                }

                if (validCandidates.length >= 8) break;
            } catch(e) {}
        }

        if (validCandidates.length === 0) {
            return res.status(404).json({ error: `No se encontró versión de estudio limpia (±10s de duración oficial)` });
        }

        validCandidates.sort((a, b) => {
            const aIsSc = a.url.includes('soundcloud.com') ? 1 : 0;
            const bIsSc = b.url.includes('soundcloud.com') ? 1 : 0;
            if (Math.abs(a.diff - b.diff) <= 3 && aIsSc !== bIsSc) {
                return bIsSc - aIsSc;
            }
            return a.diff - b.diff;
        });

        let dlSuccess = false;
        let downloadedCandidate = null;

        for (let i = 0; i < validCandidates.length; i++) {
            const cand = validCandidates[i];
            const downloadUrl = cand.url.startsWith('http') ? cand.url : `https://www.youtube.com/watch?v=${cand.id}`;

            console.log(`[RECOMMENDATION DOWNLOAD] Probando candidato [${i + 1}/${validCandidates.length}]: "${cand.title}"`);
            const ok = await new Promise((resolve) => {
                execFileWithTreeKill(ytdlpBin, [...baseArgs, '--ffmpeg-location', ffmpegDir, '-x', '--audio-format', 'mp3', '--audio-quality', '0', '-o', tempOutput, downloadUrl], { maxBuffer: 10 * 1024 * 1024, timeout: 45000, windowsHide: true }, (err) => {
                    if (!err && fs.existsSync(tempOutput)) {
                        const stats = fs.statSync(tempOutput);
                        if (stats.size >= 800000) return resolve(true);
                    }
                    try { if (fs.existsSync(tempOutput)) fs.unlinkSync(tempOutput); } catch(e){}
                    resolve(false);
                });
            });

            if (ok) {
                dlSuccess = true;
                downloadedCandidate = cand;
                break;
            }
        }

        if (!dlSuccess) {
            return res.status(500).json({ error: 'No se pudo descargar ninguna de las versiones disponibles (bloqueo DRM o protegida)' });
        }

        fs.copyFileSync(tempOutput, targetFilePath);
        try { fs.unlinkSync(tempOutput); } catch(e){}

        console.log(`✅ [RECOMMENDATION DOWNLOAD] Canción guardada exitosamente en [${targetPlaylist}]: ${targetFilePath}`);

        invalidateCollectionIndex();
        delete cachedPlaylistsCatalogs[targetPlaylist];

        const relUrl = `/media-music/${encodeURIComponent(targetPlaylist)}/${encodeURIComponent(targetFileName)}`;

        res.json({
            success: true,
            playlist: targetPlaylist,
            fileName: targetFileName,
            relUrl,
            artist,
            title: cleanT,
            duration: downloadedCandidate ? downloadedCandidate.duration : null
        });
    } catch(e) {
        console.error('Error en /api/recommendations/download:', e.message);
        res.status(500).json({ error: e.message });
    }
}

function handleRecommendationsGetDismissed(req, res) {
    try {
        const playlist = req.query.playlist ? normalizePlaylistKey(req.query.playlist) : null;
        const d = loadDismissedRecommendations();
        const list = Object.entries(d).map(([key, item]) => ({
            key,
            artist: item.artist,
            title: item.title,
            dismissedAt: item.dismissedAt || null,
            playlist: item.playlist || null,
            isOwned: isSongInCollection(item.artist, item.title)
        }));

        list.sort((a, b) => new Date(b.dismissedAt || 0) - new Date(a.dismissedAt || 0));

        res.json({
            count: list.length,
            dismissed: list
        });
    } catch(e) {
        console.error('Error en /api/recommendations/dismissed:', e.message);
        res.status(500).json({ error: e.message });
    }
}

function handleRecommendationsDismiss(req, res) {
    try {
        const { artist, title, playlist } = req.body;
        if (!artist || !title) return res.status(400).json({ error: 'Faltan parámetros' });

        const d = loadDismissedRecommendations();
        const k = getRecommendationDismissedKey(artist, title);
        d[k] = {
            artist,
            title,
            playlist: playlist || null,
            dismissedAt: new Date().toISOString()
        };
        saveDismissedRecommendations();
        console.log(`🚫 [RECOMMENDATION DISMISS] Sugerencia descartada: ${artist} - ${title}`);
        res.json({ success: true, key: k, totalDismissed: Object.keys(d).length });
    } catch(e) {
        res.status(500).json({ error: e.message });
    }
}

function handleRecommendationsUndismiss(req, res) {
    try {
        const { artist, title } = req.body;
        if (!artist || !title) return res.status(400).json({ error: 'Faltan parámetros' });

        const d = loadDismissedRecommendations();
        const k = getRecommendationDismissedKey(artist, title);
        let removed = false;
        if (d[k]) {
            delete d[k];
            removed = true;
        }

        const cleanTit = normalizeSearchText(cleanSongTitle(title));
        const tokens = getArtistTokens(artist);
        const fullArt = normalizeSearchText(artist);

        for (const [key, item] of Object.entries(d)) {
            const itemTit = normalizeSearchText(cleanSongTitle(item.title || ''));
            const titleMatches = (itemTit === cleanTit) || 
                (cleanTit.length >= 4 && itemTit.length >= 4 && (cleanTit.includes(itemTit) || itemTit.includes(cleanTit)));

            if (titleMatches) {
                const itemFullArt = normalizeSearchText(item.artist || '');
                let artMatches = (fullArt === itemFullArt) || 
                    (fullArt.length >= 4 && itemFullArt.length >= 4 && (fullArt.includes(itemFullArt) || itemFullArt.includes(fullArt)));

                if (!artMatches) {
                    const itemTokens = getArtistTokens(item.artist || '');
                    if (tokens.length === 0 || itemTokens.length === 0) {
                        artMatches = true;
                    } else {
                        artMatches = tokens.some(t => itemTokens.some(it => t === it || (t.length >= 3 && it.length >= 3 && (t.includes(it) || it.includes(t)))));
                    }
                }

                if (artMatches) {
                    delete d[key];
                    removed = true;
                }
            }
        }

        if (removed) {
            saveDismissedRecommendations();
            console.log(`↩️ [RECOMMENDATION UNDISMISS] Sugerencia restaurada: ${artist} - ${title}`);
        }
        res.json({ success: true, totalDismissed: Object.keys(d).length });
    } catch(e) {
        res.status(500).json({ error: e.message });
    }
}

// Registro de Rutas (todo el radar de emisoras/descubridor de éxitos: fuera del acceso público)
app.get('/api/recommendations/dismissed', handleRecommendationsGetDismissed);
app.get('/api/recommendations/catalog', handleRecommendationsCatalog);
app.get('/api/recommendations/radio-radar', handleRecommendationsRadioRadar);
app.get('/api/recommendations/preview', handleRecommendationsPreview);
app.post('/api/recommendations/download', handleRecommendationsDownload);
app.post('/api/recommendations/dismiss', handleRecommendationsDismiss);
app.post('/api/recommendations/undismiss', handleRecommendationsUndismiss);

// Compatibilidad retro retro-hits
app.get('/api/retro-hits/catalog', (req, res) => {
    req.query.playlist = req.query.playlist || 'Música viejuna';
    return handleRecommendationsCatalog(req, res);
});
app.get('/api/retro-hits/radio-radar', (req, res) => {
    req.query.playlist = req.query.playlist || 'Música viejuna';
    return handleRecommendationsRadioRadar(req, res);
});
app.get('/api/retro-hits/preview', handleRecommendationsPreview);
app.post('/api/retro-hits/dismiss', handleRecommendationsDismiss);
app.post('/api/retro-hits/undismiss', handleRecommendationsUndismiss);
app.post('/api/retro-hits/add-to-viejuna', (req, res) => {
    req.body.playlist = 'Música viejuna';
    return handleRecommendationsDownload(req, res);
});


// Manejador global de errores de Express (evita que cualquier excepción no capturada rompa la conexión HTTP con 502)
app.use((err, req, res, next) => {
    console.error('⚠️ [EXPRESS ROUTE ERROR]', req.method, req.path, ':', err && (err.stack || err.message || err));
    if (!res.headersSent) {
        res.status(err.status || 500).json({ error: err.message || 'Error interno del servidor' });
    }
});

const PORT = parseInt(process.env.PORT, 10) || 8087;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Servidor de Música corriendo en http://localhost:${PORT}`);
    // Precalentar caché de playlists en memoria para respuesta instantánea (<5ms)
    setTimeout(() => {
        try {
            console.log("⚡ Precalentando caché de playlists en memoria...");
            computePlaylistsResponse();
            console.log("⚡ Caché de playlists precalentada.");
        } catch(e) {
            console.error("Error precalentando playlists:", e.message);
        }
    }, 1000);

    // Iniciar muestreador 24/7 en segundo plano (cada 20 minutos)
    setTimeout(() => {
        autoCollectRadioAirplayInBackground();
    }, 15000);
    setInterval(autoCollectRadioAirplayInBackground, 20 * 60 * 1000);
});