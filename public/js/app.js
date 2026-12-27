// ==========================================================================
// 📡 Google Cast Web SDK (Chromecast / Smart TV)
// ==========================================================================
let castRemotePlayer = null;
let castRemotePlayerController = null;
let isCastSdkReady = false;

window['__onGCastApiAvailable'] = function(isAvailable) {
    if (isAvailable && window.cast && cast.framework) {
        try {
            const savedCastId = (typeof safeStorage !== 'undefined' ? safeStorage.getItem('cast_custom_app_id') : null) || window.__CAST_CUSTOM_APP_ID;
            // Por defecto usar el receptor universal oficial de Google (DEFAULT_MEDIA_RECEIVER_APP_ID: CC1AD845)
            // para que todos los dispositivos (Dormitorio, Comedor, etc.) se conecten de inmediato sin cuelgues ni esperas.
            // Receptor Modo TV / Modo Cine con vinilo y letras sincronizadas (D9CD2AFE) por defecto
            const activeReceiverId = (savedCastId === 'DEFAULT') ? chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID : (savedCastId || 'D9CD2AFE');

            cast.framework.CastContext.getInstance().setOptions({
                receiverApplicationId: activeReceiverId,
                autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
            });
            isCastSdkReady = true;
            castRemotePlayer = new cast.framework.RemotePlayer();
            castRemotePlayerController = new cast.framework.RemotePlayerController(castRemotePlayer);
            console.log('✅ Google Cast SDK inicializado correctamente');
            if (typeof window.__onCastSdkReadyCallback === 'function') {
                window.__onCastSdkReadyCallback();
            }
        } catch(e) {
            console.warn('Aviso inicializando Google Cast Context:', e.message);
        }
    }
};

const memoryStore = {};
const safeStorage = {
    getItem(key) {
        try {
            return localStorage.getItem(key);
        } catch(e) {
            return memoryStore[key] || null;
        }
    },
    setItem(key, val) {
        try {
            localStorage.setItem(key, val);
        } catch(e) {
            memoryStore[key] = val;
        }
    },
    removeItem(key) {
        try {
            localStorage.removeItem(key);
        } catch(e) {
            delete memoryStore[key];
        }
    }
};

const _escapeHtmlMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>"']/g, ch => _escapeHtmlMap[ch]);
}

function normalizeText(str) {
    if (!str) return '';
    return str
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

function checkMatch(track, query) {
    if (!query) return true;
    const normQuery = normalizeText(query);
    if (!normQuery) return true;

    const normArtist = normalizeText(track.artist);
    const normTitle = normalizeText(track.title);
    const normRawTitle = normalizeText(track.rawTitle);
    const normAlbum = normalizeText(track.album);

    return normArtist.includes(normQuery) || 
           normTitle.includes(normQuery) || 
           normRawTitle.includes(normQuery) || 
           normAlbum.includes(normQuery);
}

function formatBriefDate(releaseDate, releaseYear) {
    const months = ['Ene.', 'Feb.', 'Mar.', 'Abr.', 'May.', 'Jun.', 'Jul.', 'Ago.', 'Sep.', 'Oct.', 'Nov.', 'Dic.'];
    if (releaseDate && typeof releaseDate === 'string') {
        const cleanD = releaseDate.split('T')[0];
        const parts = cleanD.split('-');
        if (parts.length >= 2) {
            const year = parts[0];
            const monthNum = parseInt(parts[1], 10);
            if (monthNum >= 1 && monthNum <= 12) {
                return `${months[monthNum - 1]} ${year}`;
            }
        } else if (parts.length === 1 && parts[0].length === 4) {
            return parts[0];
        }
    }
    if (releaseYear && releaseYear !== '2000') return `${releaseYear}`;
    return releaseYear || '';
}

function switchModalTab(targetTabId) {
    document.querySelectorAll('.modal-nav-tab').forEach(b => {
        if (b.getAttribute('data-modal-tab') === targetTabId) {
            b.classList.add('active');
        } else {
            b.classList.remove('active');
        }
    });
    document.querySelectorAll('.modal-tab-content').forEach(c => {
        if (c.id === targetTabId) {
            c.classList.add('active');
            c.scrollTop = 0;
            c.scrollTo({ top: 0, behavior: 'instant' });
        } else {
            c.classList.remove('active');
        }
    });
    const modalContent = document.querySelector('.song-modal-content') || document.querySelector('.modal-body');
    if (modalContent) {
        modalContent.scrollTop = 0;
        modalContent.scrollTo({ top: 0, behavior: 'instant' });
    }
}

function formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

    document.addEventListener('DOMContentLoaded', () => {
    // Acceso público (musicamix.majecruz.es): oculta edición de subtítulos/audio/carátulas
    // y el radar de emisoras. El bloqueo real está en el servidor (blockInPublicMode); esto
    // solo evita mostrar botones que darían 403 al pulsarlos.
    fetch('/api/session-info').then(r => {
        if (r.status === 401) {
            window.location.href = '/login.html';
            return null;
        }
        return r.json();
    }).then(data => {
        if (!data) return;
        if (data.error === 'No autenticado') {
            window.location.href = '/login.html';
            return;
        }
        if (data && data.publicMode) {
            document.body.classList.add('public-mode');
        }
    }).catch(() => {});

    let allPlaylists = {};
    let currentTab = 'Música viejuna';
    let searchQuery = '';
    let quickFilterQuery = '';
    let sortBy = 'random';
    let sortAsc = true;
    let viewMode = 'grid';
    let activeQuickPill = 'all';

    // Playback State Engine
    let playbackMode = 'idle'; // 'idle' | 'single' | 'playlist_shuffle' | 'party_dj' | 'search_shuffle'
    let activePlaylistQueue = [];
    let currentQueueIndex = 0;
    let currentPlayingSong = null;
    let currentModalSong = null;

    let currentDisplayedTracks = [];
    let currentSearchShuffleTracks = [];
    let currentSearchShuffleLabel = '';
    let currentSearchShufflePoolKey = '';

    // Cinema state (declaradas explícitamente para evitar globales implícitas)
    let cinemaCurrentTrackList = [];
    let cinemaCurrentIndex = 0;
    let currentCinemaActiveLine = -1;
    let cinemaParsedLyrics = [];
    let isUserScrollingCinema = false;
    let userScrollTimer = null;

    // ==========================================================================
    // ✨ Limpiador Inteligente de Títulos Visuales (DisplayTitle)
    // ==========================================================================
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

    // ==========================================================================
    // 🖼️ Funcionalidad para Cambiar Carátula del Álbum (Modal & Búsqueda)
    // ==========================================================================
    
    // ==========================================================================
    // 📶 Funcionalidad de Transmisión a Smart TV & Chromecast
    // ==========================================================================
    let isCastConnected = false;

    // El Chromecast hace su propia petición HTTP al servidor para descargar el audio, sin
    // la cookie de sesión del navegador que lo invocó — con la web protegida por login, esa
    // petición directa recibía 401 y el Chromecast se quedaba conectado pero mudo. Se pide
    // una URL firmada de un solo archivo (válida unas horas) y se cambia el <audio> a esa
    // URL. Vive en este ámbito (no dentro de initChromecastFeature) porque playQueueTrack
    // también la necesita, para que cambiar de canción no rompa una transmisión en curso.
    async function makeCurrentSrcCastable() {
        if (!mainMusicAudio) return;
        let urlToCheck = mainMusicAudio.currentSrc || mainMusicAudio.src;
        if ((!urlToCheck || urlToCheck === window.location.href) && currentPlayingSong) {
            urlToCheck = currentPlayingSong.audioUrl || (currentPlayingSong.videoItem ? currentPlayingSong.videoItem.streamUrl : null) || currentPlayingSong.videoPath;
        }
        if (!urlToCheck) return;
        try {
            const current = new URL(urlToCheck, window.location.origin);
            const relPath = decodeURIComponent(current.pathname);
            if (!(relPath.startsWith('/media-music/') || relPath.startsWith('/media-videos/'))) return;
            if (current.search.includes('mtoken=')) return; // ya es una URL firmada
            const res = await fetch(`/api/media-token?path=${encodeURIComponent(relPath)}`);
            const data = await res.json();
            if (data && data.url) {
                const tokenUrl = encodeURI(decodeURI(new URL(data.url, window.location.origin).href));
                const resumeAt = mainMusicAudio.currentTime || 0;
                const wasPlaying = !mainMusicAudio.paused;
                mainMusicAudio.src = tokenUrl;
                mainMusicAudio.currentTime = resumeAt;
                if (wasPlaying) { try { await mainMusicAudio.play(); } catch(e){} }
            }
        } catch(e) {
            console.log('No se pudo preparar una URL firmada para transmitir:', e.message);
        }
    }

    function initChromecastFeature() {
        const cinemaOverlayEl = document.getElementById('cinema-overlay');
        const btnCinemaTvToggle = document.getElementById('btn-cinema-tv-toggle');
        let isTvModeActive = safeStorage.getItem('cinema_tv_mode') === 'true' || window.location.hash.includes('tv') || window.location.hash.includes('cinema');
        let tvIdleTimer = null;

        function setCinemaTvMode(active, notify = true) {
            isTvModeActive = !!active;
            safeStorage.setItem('cinema_tv_mode', isTvModeActive ? 'true' : 'false');

            if (cinemaOverlayEl) {
                if (isTvModeActive) {
                    cinemaOverlayEl.classList.add('tv-mode');
                } else {
                    cinemaOverlayEl.classList.remove('tv-mode');
                    cinemaOverlayEl.classList.remove('idle-cursor');
                }
            }

            if (btnCinemaTvToggle) {
                if (isTvModeActive) {
                    btnCinemaTvToggle.classList.add('active');
                    btnCinemaTvToggle.innerHTML = '<i class="fa-solid fa-tv"></i> Modo TV: Activo';
                    btnCinemaTvToggle.title = 'Modo TV limpio activo (sin botones de retoque). Haz clic para volver a ver herramientas';
                } else {
                    btnCinemaTvToggle.classList.remove('active');
                    btnCinemaTvToggle.innerHTML = '<i class="fa-solid fa-tv"></i> Modo TV';
                    btnCinemaTvToggle.title = 'Alternar Modo TV Limpio (oculta botones de retoque)';
                }
            }

            const isCinOpen = cinemaOverlayEl && cinemaOverlayEl.style.display === 'flex';
            if (notify && isCinOpen) {
                if (isTvModeActive) {
                    showSyncNotification('📺 Modo TV activado: Pantalla limpia sin botones de retoque');
                } else {
                    showSyncNotification('🛠️ Herramientas de retoque visibles');
                }
            }
        }

        // Configurar auto-hide de controles tras inactividad en Modo TV
        function resetTvIdleTimer() {
            if (!cinemaOverlayEl || !isTvModeActive) return;
            cinemaOverlayEl.classList.remove('idle-cursor');
            if (tvIdleTimer) clearTimeout(tvIdleTimer);
            tvIdleTimer = setTimeout(() => {
                const isCinOpen = cinemaOverlayEl && cinemaOverlayEl.style.display === 'flex';
                if (isCinOpen && isTvModeActive) {
                    cinemaOverlayEl.classList.add('idle-cursor');
                }
            }, 3500);
        }

        if (cinemaOverlayEl) {
            cinemaOverlayEl.addEventListener('mousemove', resetTvIdleTimer);
            cinemaOverlayEl.addEventListener('pointerdown', resetTvIdleTimer);
        }

        if (btnCinemaTvToggle) {
            btnCinemaTvToggle.addEventListener('click', (e) => {
                e.stopPropagation();
                setCinemaTvMode(!isTvModeActive, true);
            });
        }

        // Estado inicial de Modo TV
        setCinemaTvMode(isTvModeActive, false);

        const btnCinemaCastHeader = document.getElementById('btn-cinema-cast-header');
        const btnMusicCast = document.getElementById('music-btn-cast');

        function updateCastVisualState(active) {
            isCastConnected = active;
            const buttons = [btnCinemaCastHeader, btnMusicCast];
            buttons.forEach(btn => {
                if (btn) {
                    if (active) {
                        btn.classList.add('cast-active');
                        btn.title = 'Transmitiendo en directo a Chromecast / Smart TV';
                    } else {
                        btn.classList.remove('cast-active');
                        btn.title = 'Transmitir a Smart TV / Chromecast';
                    }
                }
            });
        }

        async function loadCurrentTrackOnCast() {
            if (!window.cast || !cast.framework) return;
            const context = cast.framework.CastContext.getInstance();
            const session = context.getCurrentSession();
            if (!session || !currentPlayingSong) return;

            // Silenciar o pausar audio local para no solapar el sonido
            if (mainMusicAudio && !mainMusicAudio.paused) {
                mainMusicAudio.pause();
                updateMusicBarState(true);
            }

            try {
                let playableUrl = currentPlayingSong.audioUrl || (currentPlayingSong.videoItem ? currentPlayingSong.videoItem.streamUrl : null) || currentPlayingSong.videoPath;
                if (!playableUrl && mainMusicAudio) playableUrl = mainMusicAudio.src;
                if (!playableUrl) return;

                const parsed = new URL(playableUrl, window.location.origin);
                let relPath = decodeURIComponent(parsed.pathname);
                let finalUrl = parsed.href;

                // Si es una ruta protegida sin token, obtener token firmado para Chromecast
                if ((relPath.startsWith('/media-music/') || relPath.startsWith('/media-videos/')) && !parsed.search.includes('mtoken=')) {
                    try {
                        const res = await fetch(`/api/media-token?path=${encodeURIComponent(relPath)}`);
                        const data = await res.json();
                        if (data && data.url) {
                            const tokenUrl = new URL(data.url, window.location.origin);
                            finalUrl = encodeURI(decodeURI(tokenUrl.href));
                        } else {
                            finalUrl = encodeURI(decodeURI(finalUrl));
                        }
                    } catch(e){}
                }

                // Detección precisa de MIME Type para Google Cast (audio/mpeg para MP3, video/mp4 para MP4)
                let contentType = 'audio/mpeg';
                const lowerUrl = finalUrl.toLowerCase();
                if (lowerUrl.includes('.mp4')) {
                    contentType = 'video/mp4';
                } else if (lowerUrl.includes('.m4a')) {
                    contentType = 'audio/mp4';
                } else if (lowerUrl.includes('.flac')) {
                    contentType = 'audio/flac';
                } else if (lowerUrl.includes('.ogg')) {
                    contentType = 'audio/ogg';
                } else if (lowerUrl.includes('.mp3')) {
                    contentType = 'audio/mpeg';
                }

                // Obtener letras si aún no están cargadas en memoria
                let trackLyrics = (typeof cinemaParsedLyrics !== 'undefined' && cinemaParsedLyrics && cinemaParsedLyrics.length > 0) ? cinemaParsedLyrics : [];
                if (trackLyrics.length === 0) {
                    try {
                        const lrcRes = await fetch(`/api/track/detail?artist=${encodeURIComponent(currentPlayingSong.artist)}&title=${encodeURIComponent(currentPlayingSong.rawTitle || currentPlayingSong.title)}`);
                        if (lrcRes.ok) {
                            const lrcData = await lrcRes.json();
                            if (lrcData && lrcData.lyrics) trackLyrics = lrcData.lyrics;
                        }
                    } catch(e){}
                }

                const mediaInfo = new chrome.cast.media.MediaInfo(finalUrl, contentType);
                mediaInfo.streamType = chrome.cast.media.StreamType.BUFFERED;
                mediaInfo.metadata = new chrome.cast.media.MusicTrackMediaMetadata();
                mediaInfo.metadata.title = currentPlayingSong.title || currentPlayingSong.rawTitle || 'Canción';
                mediaInfo.metadata.artist = currentPlayingSong.artist || '';
                if (currentPlayingSong.album) mediaInfo.metadata.albumName = currentPlayingSong.album;
                if (currentPlayingSong.coverUrl) {
                    const absCover = new URL(currentPlayingSong.coverUrl, window.location.origin).href;
                    mediaInfo.metadata.images = [new chrome.cast.Image(absCover)];
                }

                // Enviar datos completos de Modo TV (letras sincronizadas, carátula, álbum) al receptor de la Smart TV
                mediaInfo.customData = {
                    title: currentPlayingSong.title || currentPlayingSong.rawTitle || 'Canción',
                    artist: currentPlayingSong.artist || '',
                    album: currentPlayingSong.album || '',
                    coverUrl: currentPlayingSong.coverUrl ? new URL(currentPlayingSong.coverUrl, window.location.origin).href : '',
                    lyrics: trackLyrics
                };

                const request = new chrome.cast.media.LoadRequest(mediaInfo);
                request.currentTime = mainMusicAudio ? (mainMusicAudio.currentTime || 0) : 0;
                request.autoplay = true;

                showSyncNotification(`📡 Enviando "${currentPlayingSong.title}" a la TV...`);
                await session.loadMedia(request);
                console.log('📡 Audio cargado con éxito en Google Cast:', finalUrl, contentType);
                showSyncNotification(`🎵 Reproduciendo en ${session.getCastDevice()?.friendlyName || 'Chromecast'}`);
            } catch(err) {
                console.warn('Aviso cargando media en Cast:', err);
                showSyncNotification('⚠️ Error al cargar la canción en Chromecast');
            }
        }

        function setupCastSdkListeners() {
            if (!window.cast || !cast.framework) return;
            try {
                const context = cast.framework.CastContext.getInstance();
                context.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (event) => {
                    switch (event.sessionState) {
                        case cast.framework.SessionState.SESSION_STARTED:
                        case cast.framework.SessionState.SESSION_RESUMED: {
                            const session = context.getCurrentSession();
                            const devName = session?.getCastDevice()?.friendlyName || 'Smart TV / Chromecast';
                            updateCastVisualState(true);
                            showSyncNotification(`✅ Transmitiendo en ${devName}`);
                            loadCurrentTrackOnCast();
                            break;
                        }
                        case cast.framework.SessionState.SESSION_ENDED:
                            updateCastVisualState(false);
                            showSyncNotification('ℹ️ Transmisión finalizada en Chromecast');
                            break;
                    }
                });

                if (castRemotePlayerController) {
                    castRemotePlayerController.addEventListener(cast.framework.RemotePlayerEventType.IS_PAUSED_CHANGED, () => {
                        if (isCastConnected && castRemotePlayer) {
                            updateMusicBarState(!castRemotePlayer.isPaused);
                        }
                    });
                    castRemotePlayerController.addEventListener(cast.framework.RemotePlayerEventType.CURRENT_TIME_CHANGED, () => {
                        if (isCastConnected && castRemotePlayer && castRemotePlayer.duration) {
                            const curr = castRemotePlayer.currentTime;
                            const dur = castRemotePlayer.duration;
                            if (musicTimeCurr) musicTimeCurr.textContent = formatTime(curr);
                            if (musicTimeDur) musicTimeDur.textContent = formatTime(dur);
                            if (musicSeekSlider && !musicSeekSlider.dragging) {
                                musicSeekSlider.value = (curr / dur) * 100;
                            }
                            if (cinemaTimeCurr) cinemaTimeCurr.textContent = formatTime(curr);
                            if (cinemaTimeDur) cinemaTimeDur.textContent = formatTime(dur);
                            if (cinemaSeekSlider && !cinemaSeekSlider.dragging) {
                                cinemaSeekSlider.value = (curr / dur) * 100;
                            }
                        }
                    });
                    castRemotePlayerController.addEventListener(cast.framework.RemotePlayerEventType.PLAYER_STATE_CHANGED, () => {
                        if (isCastConnected && castRemotePlayer && castRemotePlayer.playerState === chrome.cast.media.PlayerState.IDLE) {
                            if (mainMusicAudio) mainMusicAudio.dispatchEvent(new Event('ended'));
                        }
                    });
                }
            } catch(e) {
                console.warn('Aviso configurando listeners de Cast SDK:', e);
            }
        }

        if (isCastSdkReady) {
            setupCastSdkListeners();
        } else {
            window.__onCastSdkReadyCallback = setupCastSdkListeners;
        }

        // 1. Escuchar eventos de la Remote Playback API nativa del navegador en mainMusicAudio (fallback AirPlay / Safari)
        if (mainMusicAudio && mainMusicAudio.remote) {
            mainMusicAudio.remote.addEventListener('connecting', () => {
                showSyncNotification('🔄 Conectando con dispositivo Chromecast...');
            });
            mainMusicAudio.remote.addEventListener('connect', () => {
                updateCastVisualState(true);
                showSyncNotification('✅ Transmitiendo audio a Chromecast / Smart TV');
                // Silenciar el nodo local de audio en el móvil para que suene exclusivamente en la TV
                if (audioCtx && normalizerGainNode) {
                    normalizerGainNode.gain.setValueAtTime(0, audioCtx.currentTime);
                }
            });
            mainMusicAudio.remote.addEventListener('disconnect', () => {
                updateCastVisualState(false);
                showSyncNotification('ℹ️ Transmisión finalizada');
                // Restaurar el volumen en el móvil al desconectar
                if (audioCtx && normalizerGainNode) {
                    normalizerGainNode.gain.setValueAtTime(1.8, audioCtx.currentTime);
                }
            });
        }

        // Transmitir: abre selector de Google Cast, AirPlay o Remote Playback API
        async function triggerCast() {
            if (window.location.hostname.startsWith('100.') || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
                showSyncNotification('💡 Para transmitir a la TV, accede desde https://musicamix.staygandia.es (la tele no tiene Tailscale).');
            }

            if (!currentPlayingSong && (!mainMusicAudio || !mainMusicAudio.src)) {
                showSyncNotification('⚠️ Primero reproduce una canción antes de transmitir a la TV o Chromecast.');
                return;
            }

            // Preparar SIEMPRE la URL firmada con token antes de pedir conexión a cualquier dispositivo remoto
            await makeCurrentSrcCastable();

            // 1. Google Cast Web SDK oficial (Chrome / Edge en Windows, Android, Mac)
            if (window.cast && cast.framework) {
                try {
                    const context = cast.framework.CastContext.getInstance();
                    await context.requestSession();
                    return;
                } catch(err) {
                    if (err !== 'cancel' && err !== 'user_cancel') {
                        console.log('Google Cast requestSession aviso:', err);
                    }
                    return;
                }
            }

            // 2. AirPlay en Safari / iOS
            if (mainMusicAudio && typeof mainMusicAudio.webkitShowPlaybackTargetPicker === 'function') {
                mainMusicAudio.webkitShowPlaybackTargetPicker();
                makeCurrentSrcCastable();
                return;
            }

            // 3. Fallback Remote Playback API nativo
            if (mainMusicAudio && mainMusicAudio.remote) {
                try {
                    await mainMusicAudio.remote.prompt();
                    return;
                } catch(err) {
                    if (!err.message?.includes('dismissed')) {
                        console.log('Remote playback cancelado o no disponible:', err.message);
                    }
                    return;
                }
            }

            showSyncNotification('ℹ️ Tu navegador no soporta transmitir a Chromecast/AirPlay. Prueba con Google Chrome.');
        }

        function toggleCastReceiverMode() {
            const currentMode = (safeStorage.getItem('cast_custom_app_id') === 'TV' || safeStorage.getItem('cast_custom_app_id') === 'D9CD2AFE') ? 'TV' : 'DEFAULT';
            if (currentMode === 'TV') {
                const conf = confirm('📺 Estás en Modo TV (Receptor con vinilo y letras D9CD2AFE).\n\nSi Google aún no ha terminado de propagar tu app a tu Chromecast o no aparece en la lista:\n\n¿Deseas cambiar temporalmente al Modo Estándar de Google (compatible de inmediato con todos tus dispositivos)?\n\n(La página se recargará automáticamente)');
                if (conf) {
                    safeStorage.setItem('cast_custom_app_id', 'DEFAULT');
                    window.location.reload();
                }
            } else {
                const conf = confirm('📻 Estás en Modo Estándar de Google.\n\n¿Deseas volver a activar el Modo TV Personalizado (con vinilo giratorio y letras de karaoke en la televisión)?\n\n(La página se recargará automáticamente)');
                if (conf) {
                    safeStorage.setItem('cast_custom_app_id', 'D9CD2AFE');
                    window.location.reload();
                }
            }
        }

        [btnCinemaCastHeader, btnMusicCast].forEach(btn => {
            if (btn) {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    triggerCast();
                });
                btn.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleCastReceiverMode();
                });
                // Pulsación larga en pantalla táctil (móvil) para alternar receptor
                let touchTimer = null;
                btn.addEventListener('touchstart', () => {
                    touchTimer = setTimeout(() => {
                        touchTimer = null;
                        toggleCastReceiverMode();
                    }, 800);
                }, { passive: true });
                btn.addEventListener('touchend', () => { if (touchTimer) clearTimeout(touchTimer); });
                btn.addEventListener('touchmove', () => { if (touchTimer) clearTimeout(touchTimer); });
            }
        });
    }

    function initCoverChangeFeature() {
        const btnCinemaChangeCover = document.getElementById('btn-cinema-change-cover');
        const btnCinemaToolbarCover = document.getElementById('btn-cinema-toolbar-cover');
        const modalChangeCover = document.getElementById('modal-change-cover');
        const btnCloseChangeCover = document.getElementById('btn-close-change-cover');
        const changeCoverTrackName = document.getElementById('change-cover-track-name');
        const inputCoverSearch = document.getElementById('input-cover-search');
        const btnCoverSearch = document.getElementById('btn-cover-search');
        const btnCoverGoogleImages = document.getElementById('btn-cover-google-images');
        const inputCoverCustomUrl = document.getElementById('input-cover-custom-url');
        const btnCoverApplyUrl = document.getElementById('btn-cover-apply-url');
        const coverResultsGrid = document.getElementById('cover-results-grid');
        const coverResultsCount = document.getElementById('cover-results-count');
        const coverStatusMsg = document.getElementById('cover-status-msg');

        let currentCoverTrack = null;

        function openCoverModal(track) {
            currentCoverTrack = track || currentPlayingSong || (cinemaCurrentTrackList && cinemaCurrentTrackList.length > 0 ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (!currentCoverTrack) {
                showSyncNotification('⚠️ No hay ninguna canción seleccionada');
                return;
            }

            const tTitle = currentCoverTrack.title || currentCoverTrack.rawTitle || '';
            const tArtist = currentCoverTrack.artist || '';
            const rawAlb = currentCoverTrack.album || '';
            const isGenericAlb = !rawAlb || rawAlb === 'Álbum Desconocido' || rawAlb === 'Álbum' || rawAlb === 'Álbum Oficial';
            const tAlbum = isGenericAlb ? '' : rawAlb;

            const cleanT = (typeof cleanTrackTitle === 'function') ? cleanTrackTitle(tTitle) : tTitle;

            // Mostrar Artista, Canción y Álbum en el encabezado
            if (changeCoverTrackName) {
                changeCoverTrackName.innerHTML = `<strong>${escapeHtml(tArtist)}</strong> • ${escapeHtml(tTitle)}${tAlbum ? ` <span style="display:inline-flex; align-items:center; gap:4px; opacity:0.85; margin-left:6px; font-size:0.8rem; background:rgba(255,255,255,0.08); padding:2px 8px; border-radius:10px;"><i class="fa-solid fa-compact-disc"></i> ${escapeHtml(tAlbum)}</span>` : ''}`;
            }

            // Prioridad: Si hay álbum conocido, buscar por "Artista Álbum"; si no, por "Artista Canción"
            const albumQuery = tAlbum ? `${tArtist} ${tAlbum}`.trim() : '';
            const songQuery = `${tArtist} ${cleanT}`.trim();
            const defaultQuery = albumQuery || songQuery;

            if (inputCoverSearch) inputCoverSearch.value = defaultQuery;
            if (inputCoverCustomUrl) inputCoverCustomUrl.value = '';
            if (coverStatusMsg) coverStatusMsg.style.display = 'none';

            // Renderizar chips de búsqueda rápida para alternar con un solo clic
            const chipsContainer = document.getElementById('cover-search-chips');
            if (chipsContainer) {
                chipsContainer.innerHTML = '';
                if (albumQuery) {
                    const btnAlb = document.createElement('button');
                    btnAlb.type = 'button';
                    btnAlb.className = 'cover-chip-btn active';
                    btnAlb.innerHTML = `<i class="fa-solid fa-compact-disc"></i> Álbum: ${escapeHtml(tAlbum)}`;
                    btnAlb.onclick = () => {
                        if (inputCoverSearch) inputCoverSearch.value = albumQuery;
                        chipsContainer.querySelectorAll('.cover-chip-btn').forEach(b => b.classList.remove('active'));
                        btnAlb.classList.add('active');
                        triggerCoverSearch(albumQuery, tArtist, tAlbum, cleanT);
                    };
                    chipsContainer.appendChild(btnAlb);
                }

                const btnSong = document.createElement('button');
                btnSong.type = 'button';
                btnSong.className = `cover-chip-btn ${!albumQuery ? 'active' : ''}`;
                btnSong.innerHTML = `<i class="fa-solid fa-music"></i> Canción: ${escapeHtml(cleanT)}`;
                btnSong.onclick = () => {
                    if (inputCoverSearch) inputCoverSearch.value = songQuery;
                    chipsContainer.querySelectorAll('.cover-chip-btn').forEach(b => b.classList.remove('active'));
                    btnSong.classList.add('active');
                    triggerCoverSearch(songQuery, tArtist, '', cleanT);
                };
                chipsContainer.appendChild(btnSong);
                chipsContainer.style.display = 'flex';
            }

            if (modalChangeCover) {
                modalChangeCover.style.display = 'flex';
                setTimeout(() => modalChangeCover.classList.add('active'), 10);
            }

            triggerCoverSearch(defaultQuery, tArtist, tAlbum, cleanT);
        }

        function closeCoverModal() {
            if (modalChangeCover) {
                modalChangeCover.classList.remove('active');
                setTimeout(() => {
                    if (!modalChangeCover.classList.contains('active')) {
                        modalChangeCover.style.display = 'none';
                    }} , 250);
            }
        }

        async function triggerCoverSearch(query, artistOpt = '', albumOpt = '', titleOpt = '') {
            if (!query || !coverResultsGrid) return;
            coverResultsGrid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 36px 12px; color: var(--text-muted);">
                    <i class="fa-solid fa-spinner fa-spin fa-2x" style="color: var(--spotify-green, #1db954);"></i>
                    <p style="margin-top: 12px; font-weight: 600; color: #fff;">Buscando carátulas oficiales en HD (Deezer & iTunes)...</p>
                </div>
            `;
            if (coverResultsCount) coverResultsCount.textContent = 'Buscando...';

            try {
                const art = artistOpt || (currentCoverTrack ? currentCoverTrack.artist : '') || '';
                const alb = albumOpt || (currentCoverTrack ? currentCoverTrack.album : '') || '';
                const tit = titleOpt || (currentCoverTrack ? (currentCoverTrack.title || currentCoverTrack.rawTitle) : '') || '';
                const url = `/api/covers/search?q=${encodeURIComponent(query)}&artist=${encodeURIComponent(art)}&album=${encodeURIComponent(alb)}&title=${encodeURIComponent(tit)}`;
                const res = await fetch(url);
                const data = await res.json();
                if (data.success && data.results && data.results.length > 0) {
                    renderCoverResults(data.results);
                } else {
                    coverResultsGrid.innerHTML = `
                        <div style="grid-column: 1 / -1; text-align: center; padding: 30px 12px; color: var(--text-muted);">
                            <i class="fa-regular fa-image fa-2x"></i>
                            <p style="margin-top: 10px;">No se encontraron carátulas para "${query}". Prueba con otra búsqueda o abre Google Imágenes.</p>
                        </div>
                    `;
                    if (coverResultsCount) coverResultsCount.textContent = '0 encontradas';
                }
            } catch(err) {
                coverResultsGrid.innerHTML = `
                    <div style="grid-column: 1 / -1; text-align: center; padding: 25px; color: #ef4444;">
                        <i class="fa-solid fa-triangle-exclamation fa-2x"></i>
                        <p style="margin-top: 8px;">Error al conectar con el servicio de carátulas.</p>
                    </div>
                `;
            }
        }

        function renderCoverResults(results) {
            if (!coverResultsGrid) return;
            if (coverResultsCount) coverResultsCount.textContent = `${results.length} carátulas HD`;

            coverResultsGrid.innerHTML = '';
            results.forEach(item => {
                const card = document.createElement('div');
                card.className = 'cover-result-card';
                card.title = `Asignar como carátula: ${item.album}`;
                card.innerHTML = `
                    <img src="${escapeHtml(item.coverUrl)}" alt="${escapeHtml(item.album)}" loading="lazy" onerror="this.parentElement.style.display='none';">
                    <div class="cover-result-info">
                        <strong>${escapeHtml(item.album) || 'Álbum'}</strong><br>
                        <span class="cover-result-source">${escapeHtml(item.source) || 'Oficial'}</span>
                    </div>
                `;
                card.addEventListener('click', () => {
                    applyNewCover(item.coverUrl, item.album);
                });
                coverResultsGrid.appendChild(card);
            });
        }

        async function applyNewCover(coverUrl, album) {
            if (!currentCoverTrack || !coverUrl) return;

            if (coverStatusMsg) {
                coverStatusMsg.style.display = 'block';
                coverStatusMsg.style.background = 'rgba(29, 185, 84, 0.15)';
                coverStatusMsg.style.color = '#22c55e';
                coverStatusMsg.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Guardando carátula...';
            }

            try {
                const res = await fetch('/api/covers/save', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        artist: currentCoverTrack.artist,
                        title: currentCoverTrack.title,
                        rawTitle: currentCoverTrack.rawTitle || currentCoverTrack.title,
                        coverUrl: coverUrl,
                        album: album
                    })
                });
                const data = await res.json();
                if (data.success) {
                    currentCoverTrack.coverUrl = data.coverUrl;
                    if (data.album) currentCoverTrack.album = data.album;

                    const cinCov = document.getElementById('cinema-cover');
                    const cinBg = document.getElementById('cinema-bg');
                    const cinAlb = document.getElementById('cinema-album');
                    const musCov = document.getElementById('music-bar-cover');

                    if (cinCov) cinCov.src = data.coverUrl;
                    if (cinBg) cinBg.style.backgroundImage = `url('${data.coverUrl}')`;
                    if (cinAlb && data.album) {
                        cinAlb.textContent = `${data.album} • ${formatBriefDate(currentCoverTrack.releaseDate, currentCoverTrack.releaseYear)}`;
                    }
                    if (musCov) musCov.src = data.coverUrl;

                    const allCards = document.querySelectorAll('.track-card, .track-item');
                    allCards.forEach(card => {
                        const cardTitle = card.querySelector('.track-title')?.textContent?.trim();
                        const cardArtist = card.querySelector('.track-artist')?.textContent?.trim();
                        if (cardTitle === currentCoverTrack.title && cardArtist === currentCoverTrack.artist) {
                            const img = card.querySelector('img');
                            if (img) img.src = data.coverUrl;
                        }
                    });

                    showSyncNotification('✅ Carátula actualizada con éxito');
                    closeCoverModal();
                } else {
                    throw new Error(data.error || 'Error al guardar');
                }
            } catch(err) {
                if (coverStatusMsg) {
                    coverStatusMsg.style.display = 'block';
                    coverStatusMsg.style.background = 'rgba(239, 68, 68, 0.15)';
                    coverStatusMsg.style.color = '#ef4444';
                    coverStatusMsg.innerHTML = `⚠️ Error: ${err.message}`;
                }
            }
        }

        // Listeners de los dos botones de carátula
        if (btnCinemaToolbarCover) {
            btnCinemaToolbarCover.addEventListener('click', (e) => {
                e.stopPropagation();
                openCoverModal();
            });
        }

        if (btnCinemaChangeCover) {
            btnCinemaChangeCover.addEventListener('click', (e) => {
                e.stopPropagation();
                openCoverModal();
            });
        }

        if (btnCloseChangeCover) {
            btnCloseChangeCover.addEventListener('click', closeCoverModal);
        }

        if (modalChangeCover) {
            modalChangeCover.addEventListener('click', (e) => {
                if (e.target === modalChangeCover) closeCoverModal();
            });
        }

        if (btnCoverSearch) {
            btnCoverSearch.addEventListener('click', () => {
                triggerCoverSearch(inputCoverSearch.value.trim());
            });
        }

        if (inputCoverSearch) {
            inputCoverSearch.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    triggerCoverSearch(inputCoverSearch.value.trim());
                }
            });
        }

        if (btnCoverGoogleImages) {
            btnCoverGoogleImages.addEventListener('click', () => {
                const q = (inputCoverSearch ? inputCoverSearch.value.trim() : '') + ' album cover';
                window.open(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(q)}`, '_blank');
            });
        }

        if (btnCoverApplyUrl) {
            btnCoverApplyUrl.addEventListener('click', () => {
                const url = (inputCoverCustomUrl ? inputCoverCustomUrl.value.trim() : '');
                if (!url || !url.startsWith('http')) {
                    alert('Por favor introduce un enlace de imagen válido (https://...)');
                    return;
                }
                applyNewCover(url, 'Carátula Personalizada');
            });
        }
    }

    // Corregir artista/título mal etiquetados en origen (p.ej. "Canción 2014" cuando el
    // "2014" no forma parte del título real): sin esto, letras y "buscar otra versión"
    // nunca encuentran nada porque la búsqueda arrastra ese texto de más.
    function initEditTitleFeature() {
        const btnEditTitle = document.getElementById('btn-edit-title');
        const modalEditTitle = document.getElementById('modal-edit-title');
        const btnCloseEditTitle = document.getElementById('btn-close-edit-title');
        const inputEditArtist = document.getElementById('input-edit-title-artist');
        const inputEditTitleField = document.getElementById('input-edit-title-title');
        const inputEditDurationField = document.getElementById('input-edit-title-duration');
        const btnSaveEditTitle = document.getElementById('btn-save-edit-title');
        const editTitleStatusMsg = document.getElementById('edit-title-status-msg');

        // Controles interactivos de duración
        const editDurationPreview = document.getElementById('edit-duration-preview');
        const btnDurationMinDec = document.getElementById('btn-duration-min-dec');
        const btnDurationMinInc = document.getElementById('btn-duration-min-inc');
        const lblDurationMin = document.getElementById('lbl-duration-min');
        const btnDurationSecDec = document.getElementById('btn-duration-sec-dec');
        const btnDurationSecInc = document.getElementById('btn-duration-sec-inc');
        const lblDurationSec = document.getElementById('lbl-duration-sec');
        const btnDurationCurrentPos = document.getElementById('btn-duration-current-pos');
        const txtDurationCurrentPos = document.getElementById('txt-duration-current-pos');
        const btnDurationAudioLength = document.getElementById('btn-duration-audio-length');
        const txtDurationAudioLength = document.getElementById('txt-duration-audio-length');

        let editingTrack = null;

        function parseDurationToSec(str) {
            if (!str) return 0;
            const raw = String(str).trim().replace(',', '.');
            if (!raw) return 0;
            if (raw.includes(':')) {
                const parts = raw.split(':');
                const m = parseInt(parts[0], 10) || 0;
                const s = parseFloat(parts[1]) || 0;
                return Math.max(0, Math.round(m * 60 + s));
            } else if (raw.includes('.')) {
                const parts = raw.split('.');
                const m = parseInt(parts[0], 10) || 0;
                const s = parseFloat(parts[1]) || 0;
                return Math.max(0, Math.round(m * 60 + s));
            } else if (!isNaN(raw)) {
                return Math.max(0, Math.round(parseFloat(raw)));
            }
            return 0;
        }

        function formatSecToMmSs(totalSec) {
            const sec = Math.max(0, Math.round(totalSec || 0));
            const m = Math.floor(sec / 60);
            const s = sec % 60;
            return `${m}:${s.toString().padStart(2, '0')}`;
        }

        function syncDurationUI(totalSec, updateInputField = true) {
            const sec = Math.max(0, Math.round(totalSec || 0));
            const m = Math.floor(sec / 60);
            const s = sec % 60;
            if (updateInputField && inputEditDurationField) {
                inputEditDurationField.value = sec > 0 ? formatSecToMmSs(sec) : '';
            }
            if (lblDurationMin) lblDurationMin.textContent = m;
            if (lblDurationSec) lblDurationSec.textContent = s.toString().padStart(2, '0');
            if (editDurationPreview) {
                editDurationPreview.textContent = sec > 0 ? `⏱️ ${m}m ${s}s (${sec}s)` : '';
            }
        }

        function showEditTitleError(msg) {
            if (!editTitleStatusMsg) return;
            editTitleStatusMsg.textContent = msg;
            editTitleStatusMsg.style.display = 'block';
            editTitleStatusMsg.style.color = '#f87171';
            editTitleStatusMsg.style.background = 'rgba(248, 113, 113, 0.1)';
        }

        function openEditTitleModal() {
            editingTrack = currentPlayingSong || (cinemaCurrentTrackList && cinemaCurrentTrackList.length > 0 ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (!editingTrack) {
                showSyncNotification('⚠️ No hay ninguna canción seleccionada');
                return;
            }
            if (inputEditArtist) inputEditArtist.value = editingTrack.artist || '';
            if (inputEditTitleField) inputEditTitleField.value = editingTrack.title || '';
            
            // Cargar y sincronizar duración existente de la pista
            let initialSec = 0;
            if (editingTrack.durationMs) {
                initialSec = Math.round(editingTrack.durationMs / 1000);
            } else if (editingTrack.durationFmt) {
                initialSec = parseDurationToSec(editingTrack.durationFmt);
            }
            syncDurationUI(initialSec, true);

            // Obtener estado real de reproducción para los botones inteligentes
            const currAudioSec = (mainMusicAudio && !isNaN(mainMusicAudio.currentTime) && mainMusicAudio.currentTime > 0) ? Math.floor(mainMusicAudio.currentTime) : 0;
            if (btnDurationCurrentPos && txtDurationCurrentPos) {
                if (currAudioSec > 0) {
                    txtDurationCurrentPos.textContent = formatSecToMmSs(currAudioSec);
                    btnDurationCurrentPos.disabled = false;
                    btnDurationCurrentPos.setAttribute('data-sec', currAudioSec);
                } else {
                    txtDurationCurrentPos.textContent = '--:--';
                    btnDurationCurrentPos.disabled = true;
                }
            }

            const totalAudioSec = (mainMusicAudio && !isNaN(mainMusicAudio.duration) && isFinite(mainMusicAudio.duration) && mainMusicAudio.duration > 0) ? Math.round(mainMusicAudio.duration) : 0;
            if (btnDurationAudioLength && txtDurationAudioLength) {
                if (totalAudioSec > 0) {
                    txtDurationAudioLength.textContent = formatSecToMmSs(totalAudioSec);
                    btnDurationAudioLength.disabled = false;
                    btnDurationAudioLength.setAttribute('data-sec', totalAudioSec);
                } else {
                    txtDurationAudioLength.textContent = '--:--';
                    btnDurationAudioLength.disabled = true;
                }
            }

            if (editTitleStatusMsg) editTitleStatusMsg.style.display = 'none';
            if (modalEditTitle) {
                modalEditTitle.style.display = 'flex';
                setTimeout(() => modalEditTitle.classList.add('active'), 10);
            }
        }

        function closeEditTitleModal() {
            if (modalEditTitle) {
                modalEditTitle.classList.remove('active');
                setTimeout(() => { modalEditTitle.style.display = 'none'; }, 200);
            }
        }

        // Listener para cambios manuales en el input de duración
        if (inputEditDurationField) {
            inputEditDurationField.addEventListener('input', () => {
                const sec = parseDurationToSec(inputEditDurationField.value);
                syncDurationUI(sec, false);
            });
        }

        // Botones inteligentes de 1 solo clic
        if (btnDurationCurrentPos) {
            btnDurationCurrentPos.addEventListener('click', () => {
                const sec = parseInt(btnDurationCurrentPos.getAttribute('data-sec'), 10) || 0;
                if (sec > 0) syncDurationUI(sec, true);
            });
        }
        if (btnDurationAudioLength) {
            btnDurationAudioLength.addEventListener('click', () => {
                const sec = parseInt(btnDurationAudioLength.getAttribute('data-sec'), 10) || 0;
                if (sec > 0) syncDurationUI(sec, true);
            });
        }

        // Steppers de minutos (+ / -)
        if (btnDurationMinInc) {
            btnDurationMinInc.addEventListener('click', () => {
                const currentSec = parseDurationToSec(inputEditDurationField ? inputEditDurationField.value : '');
                syncDurationUI(currentSec + 60, true);
            });
        }
        if (btnDurationMinDec) {
            btnDurationMinDec.addEventListener('click', () => {
                const currentSec = parseDurationToSec(inputEditDurationField ? inputEditDurationField.value : '');
                syncDurationUI(Math.max(0, currentSec - 60), true);
            });
        }

        // Steppers de segundos (+ / -)
        if (btnDurationSecInc) {
            btnDurationSecInc.addEventListener('click', () => {
                const currentSec = parseDurationToSec(inputEditDurationField ? inputEditDurationField.value : '');
                syncDurationUI(currentSec + 1, true);
            });
        }
        if (btnDurationSecDec) {
            btnDurationSecDec.addEventListener('click', () => {
                const currentSec = parseDurationToSec(inputEditDurationField ? inputEditDurationField.value : '');
                syncDurationUI(Math.max(0, currentSec - 1), true);
            });
        }

        // Botones de ajuste rápido en segundos (+ / -)
        if (modalEditTitle) {
            modalEditTitle.querySelectorAll('.btn-quick-adjust').forEach(btn => {
                btn.addEventListener('click', () => {
                    const delta = parseInt(btn.getAttribute('data-delta'), 10) || 0;
                    const currentSec = parseDurationToSec(inputEditDurationField ? inputEditDurationField.value : '');
                    syncDurationUI(Math.max(10, currentSec + delta), true);
                });
            });
        }

        // Botón de edición en Modo Cine
        if (btnEditTitle) {
            btnEditTitle.addEventListener('click', (e) => {
                e.stopPropagation();
                openEditTitleModal();
            });
        }

        // Botón de edición en Barra Flotante Inferior (reemplaza al botón de normalización)
        const musicBtnEditTrack = document.getElementById('music-btn-edit-track');
        if (musicBtnEditTrack) {
            musicBtnEditTrack.addEventListener('click', (e) => {
                e.stopPropagation();
                openEditTitleModal();
            });
        }

        if (btnCloseEditTitle) btnCloseEditTitle.addEventListener('click', closeEditTitleModal);

        // Clic en la duración de Modo Cine para editar
        if (cinemaTimeDur) {
            cinemaTimeDur.addEventListener('click', (e) => {
                e.stopPropagation();
                openEditTitleModal();
                if (inputEditDurationField) setTimeout(() => inputEditDurationField.focus(), 150);
            });
        }

        // Clic en la duración de Barra Flotante para editar directamente
        if (musicTimeDur) {
            musicTimeDur.addEventListener('click', (e) => {
                e.stopPropagation();
                openEditTitleModal();
                if (inputEditDurationField) setTimeout(() => inputEditDurationField.focus(), 150);
            });
        }

        if (modalEditTitle) {
            modalEditTitle.addEventListener('click', (e) => {
                if (e.target === modalEditTitle) closeEditTitleModal();
            });
        }

        // Soporte para guardar con tecla Enter desde cualquier campo del modal
        [inputEditArtist, inputEditTitleField, inputEditDurationField].forEach(inp => {
            if (inp) {
                inp.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        if (btnSaveEditTitle && !btnSaveEditTitle.disabled) {
                            btnSaveEditTitle.click();
                        }
                    }
                });
            }
        });

        if (btnSaveEditTitle) {
            btnSaveEditTitle.addEventListener('click', async (e) => {
                if (e) {
                    e.preventDefault();
                    e.stopPropagation();
                }
                if (!editingTrack) return;
                const newArtist = (inputEditArtist.value || '').trim();
                const newTitle = (inputEditTitleField.value || '').trim();
                if (!newArtist || !newTitle) {
                    showEditTitleError('Artista y título son obligatorios');
                    return;
                }
                btnSaveEditTitle.disabled = true;
                btnSaveEditTitle.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Guardando...';
                try {
                    let res = null;
                    let rawText = '';
                    let data = null;
                    let attempts = 0;
                    const maxAttempts = 2;

                    const oldArtist = editingTrack.artist;
                    const oldTitle = editingTrack.title;
                    const oldRawTitle = editingTrack.rawTitle;

                    while (attempts < maxAttempts) {
                        attempts++;
                        try {
                            res = await fetch('/api/track/rename', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                credentials: 'include',
                                body: JSON.stringify({
                                    oldArtist,
                                    oldTitle,
                                    newArtist,
                                    newTitle,
                                    duration: inputEditDurationField ? inputEditDurationField.value.trim() : null
                                })
                            });

                            rawText = await res.text();
                            try {
                                data = rawText ? JSON.parse(rawText) : null;
                            } catch(parseErr) {
                                data = null;
                            }

                            // Si devuelve 502/503/504 por un microcorte del túnel, reintentar tras 1s
                            if ((res.status === 502 || res.status === 503 || res.status === 504) && attempts < maxAttempts) {
                                await new Promise(r => setTimeout(r, 1000));
                                continue;
                            }
                            break;
                        } catch(netErr) {
                            if (attempts < maxAttempts) {
                                await new Promise(r => setTimeout(r, 1000));
                                continue;
                            }
                            throw netErr;
                        }
                    }

                    if (!res || !res.ok) {
                        const errMsg = (data && data.error) || (rawText && rawText.length < 150 ? rawText : `Error ${res ? res.status : 'de conexión'}: ${res && res.statusText ? res.statusText : 'Servidor no disponible momentáneamente'}`);
                        throw new Error(errMsg);
                    }
                    if (!data || !data.success) {
                        throw new Error((data && data.error) || 'No se pudo guardar la información');
                    }

                    closeEditTitleModal();
                    showSyncNotification('✅ Datos actualizados');

                    // Invalidar cachés viejas
                    const oldKey = getTrackPreloadKey(editingTrack);
                    preloadedDetailsCache.delete(oldKey);

                    // 1. Actualizar el objeto de edición
                    editingTrack.artist = data.artist;
                    editingTrack.title = data.title;
                    editingTrack.rawTitle = data.title;
                    if (data.durationFmt && data.durationMs) {
                        editingTrack.durationFmt = data.durationFmt;
                        editingTrack.durationMs = data.durationMs;
                    }

                    // 2. Actualizar currentPlayingSong si corresponde
                    const isCurrentSong = currentPlayingSong && (
                        currentPlayingSong === editingTrack ||
                        (currentPlayingSong.title === oldTitle && currentPlayingSong.artist === oldArtist) ||
                        (currentPlayingSong.title === data.title && currentPlayingSong.artist === data.artist)
                    );

                    if (isCurrentSong) {
                        currentPlayingSong.artist = data.artist;
                        currentPlayingSong.title = data.title;
                        currentPlayingSong.rawTitle = data.title;
                        if (data.durationFmt && data.durationMs) {
                            currentPlayingSong.durationFmt = data.durationFmt;
                            currentPlayingSong.durationMs = data.durationMs;
                        }
                        if (musicBarTitle) musicBarTitle.textContent = data.title;
                        if (musicBarArtist) musicBarArtist.textContent = data.artist;
                        if (cinemaTitleText) cinemaTitleText.textContent = cleanDisplayTitle(data.title, data.artist);
                        if (cinemaArtist) cinemaArtist.textContent = data.artist;
                        if (cinemaTimeDur && data.durationFmt) cinemaTimeDur.textContent = data.durationFmt;
                        if (musicTimeDur && data.durationFmt) musicTimeDur.textContent = data.durationFmt;
                    }

                    // 3. Actualizar la referencia en la cola activa (activePlaylistQueue)
                    if (Array.isArray(activePlaylistQueue)) {
                        activePlaylistQueue.forEach(t => {
                            if (t && (t === editingTrack || (t.title === oldTitle && t.artist === oldArtist))) {
                                t.artist = data.artist;
                                t.title = data.title;
                                t.rawTitle = data.title;
                                if (data.durationFmt && data.durationMs) {
                                    t.durationFmt = data.durationFmt;
                                    t.durationMs = data.durationMs;
                                }
                            }
                        });
                    }

                    // 4. Actualizar la referencia en la lista de modo cine (cinemaCurrentTrackList)
                    if (Array.isArray(cinemaCurrentTrackList)) {
                        cinemaCurrentTrackList.forEach(t => {
                            if (t && (t === editingTrack || (t.title === oldTitle && t.artist === oldArtist))) {
                                t.artist = data.artist;
                                t.title = data.title;
                                t.rawTitle = data.title;
                                if (data.durationFmt && data.durationMs) {
                                    t.durationFmt = data.durationFmt;
                                    t.durationMs = data.durationMs;
                                }
                            }
                        });
                    }

                    preloadedDetailsCache.delete(getTrackPreloadKey(editingTrack));

                    // Solo re-renderizar letras/cine si el Modo Cine está actualmente abierto
                    if (cinemaOverlay && cinemaOverlay.style.display === 'flex') {
                        renderCinemaTrack(editingTrack);
                    }

                    // Recargar bibliotecas sin interrumpir la reproducción actual
                    fetchPlaylists();
                } catch(err) {
                    showEditTitleError('Error: ' + err.message);
                } finally {
                    btnSaveEditTitle.disabled = false;
                    btnSaveEditTitle.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Guardar cambios';
                }
            });
        }
    }

// Features inicializadas al final del DOMContentLoaded


    // Función centralizada para centrar suavemente la línea de karaoke activa con su traducción
    let prevCinemaActiveLine = -1;
    let prevCinemaNextLine = -1;

    function scrollCinemaActiveLyric(el, instant = false) {
        if (!cinemaLyrics || !el) return;
        if (isUserScrollingCinema) return;

        // el.offsetTop calcula directamente la distancia al contenedor sin forzar recálculo geométrico (cero reflows)
        const elTopInScroll = el.offsetTop;
        const containerHeight = cinemaLyrics.clientHeight;
        const currentScroll = cinemaLyrics.scrollTop;

        const idx = parseInt(el.getAttribute('data-index') || '-1', 10);
        
        // Para las líneas iniciales del tema o antes de 8s de canción, mantener arriba del todo
        const isNearStart = (idx <= 2) || (mainMusicAudio && mainMusicAudio.currentTime < 8) || (elTopInScroll < 90);
        const targetScroll = isNearStart
            ? 0
            : Math.max(0, elTopInScroll - (containerHeight * 0.35));

        // 🛑 REGLA DE ORO: Si tenemos que retroceder hacia arriba o estamos al inicio de la pista,
        // NUNCA hacer scroll animado ("smooth") que recorra toda la letra desde abajo hacia arriba.
        // El reseteo debe ser INSTANTÁNEO ("instant") y clavado en la posición inicial.
        const isScrollingUpwards = targetScroll < currentScroll;
        const forceInstant = instant || isNearStart || (targetScroll === 0) || (isScrollingUpwards && currentScroll > 80);

        if (forceInstant) {
            cinemaLyrics.scrollTop = targetScroll;
        } else {
            cinemaLyrics.scrollTo({
                top: targetScroll,
                behavior: 'smooth'
            });
        }
    }

    // Actualiza tanto la línea en curso (.active) como la siguiente (.next-up) para anticipar lectura de karaoke
    function updateCinemaActiveLines(activeIdx) {
        currentCinemaActiveLine = activeIdx;
        const total = (cinemaParsedLyrics && cinemaParsedLyrics.length) ? cinemaParsedLyrics.length : 0;
        const nextIdx = (activeIdx === -1) ? (total > 0 ? 0 : -1) : ((activeIdx + 1 < total) ? (activeIdx + 1) : -1);

        const allLines = document.querySelectorAll('.cinema-lyric-line');
        if (!allLines || allLines.length === 0) return;

        // Limpiar únicamente las líneas previas afectadas para evitar reescribir todo el DOM
        if (prevCinemaActiveLine >= 0 && prevCinemaActiveLine < allLines.length && prevCinemaActiveLine !== activeIdx) {
            allLines[prevCinemaActiveLine].classList.remove('active');
        }
        if (prevCinemaNextLine >= 0 && prevCinemaNextLine < allLines.length && prevCinemaNextLine !== nextIdx) {
            allLines[prevCinemaNextLine].classList.remove('next-up');
        }

        let targetActiveEl = null;
        if (activeIdx >= 0 && activeIdx < allLines.length) {
            targetActiveEl = allLines[activeIdx];
            targetActiveEl.classList.add('active');
            targetActiveEl.classList.remove('next-up');
        }
        if (nextIdx >= 0 && nextIdx < allLines.length && nextIdx !== activeIdx) {
            allLines[nextIdx].classList.add('next-up');
            allLines[nextIdx].classList.remove('active');
        }

        prevCinemaActiveLine = activeIdx;
        prevCinemaNextLine = nextIdx;

        if (targetActiveEl && cinemaLyrics && !isUserScrollingCinema) {
            scrollCinemaActiveLyric(targetActiveEl);
        }
    }


    // DOM Elements
    const songsGrid = document.getElementById('songs-grid');
    const searchInput = document.getElementById('search-input');
    const currentSectionTitle = document.getElementById('current-section-title');
    const resultsCountText = document.getElementById('results-count-text');
    const btnJellyfinSync = document.getElementById('btn-jellyfin-sync');
    const btnSmartDj = document.getElementById('btn-smart-dj');
    const btnPartyConfig = document.getElementById('btn-party-config');
    const btnSidebarPartyConfig = document.getElementById('btn-sidebar-party-config');
    const partyDropdownWrapper = document.getElementById('party-dropdown-wrapper');
    const partyDropdownMenu = document.getElementById('party-dropdown-menu');
    const partyGearIcon = document.getElementById('party-gear-icon');
    const partyDdList = document.getElementById('party-dd-list');
    const partyDdSummary = document.getElementById('party-dd-summary');
    const partyDdPlayBtn = document.getElementById('party-dd-play-btn');
    const partyDdAll = document.getElementById('party-dd-all');
    const partyDdNone = document.getElementById('party-dd-none');
    const btnSmartDjLabel = document.getElementById('btn-smart-dj-label');

    let currentPartyPoolKey = 'global_party';
    let currentPartySelectedPlaylists = [];
    const btnOpenStats = document.getElementById('btn-open-stats');
    const btnPlaylistShuffle = document.getElementById('btn-playlist-shuffle');
    const quickPillsBar = document.getElementById('quick-pills-bar');

    const sortSelect = document.getElementById('sort-select');
    const btnSortDir = document.getElementById('btn-sort-dir');
    const sortDirIcon = document.getElementById('sort-dir-icon');
    const btnViewGrid = document.getElementById('btn-view-grid');
    const btnViewList = document.getElementById('btn-view-list');
    const quickFilterInput = document.getElementById('quick-filter-input');

    // Modals
    const songModal = document.getElementById('song-modal');
    const btnCloseModal = document.getElementById('btn-close-modal');
    const btnModalCinema = document.getElementById('btn-modal-cinema');
    const statsModal = document.getElementById('stats-modal');
    const btnCloseStats = document.getElementById('btn-close-stats');
    const statsContent = document.getElementById('stats-content');

    // Floating Music Player Bar
    const mainMusicAudio = document.getElementById('main-music-audio');
    const musicPlayerBar = document.getElementById('music-player-bar');
    const musicBarCover = document.getElementById('music-bar-cover');
    const musicBarTitle = document.getElementById('music-bar-title');
    const musicBarArtist = document.getElementById('music-bar-artist');
    const musicBarMode = document.getElementById('music-bar-mode');
    const musicBtnPlay = document.getElementById('music-btn-play');
    const musicBtnPrev = document.getElementById('music-btn-prev');
    const musicBtnNext = document.getElementById('music-btn-next');
    const musicTimeCurr = document.getElementById('music-time-curr');
    const musicTimeDur = document.getElementById('music-time-dur');
    const musicSeekSlider = document.getElementById('music-seek-slider');
    const musicVolSlider = document.getElementById('music-vol-slider');
    const musicBtnMute = document.getElementById('music-btn-mute');
    const musicBtnClose = document.getElementById('music-btn-close');
    const musicBtnCinema = document.getElementById('music-btn-cinema');
    const musicBtnEditTrack = document.getElementById('music-btn-edit-track');

    // Cinema Mode Elements
    const cinemaOverlay = document.getElementById('cinema-overlay');
    const btnCloseCinema = document.getElementById('btn-close-cinema');
    const cinemaBg = document.getElementById('cinema-bg');
    const cinemaCover = document.getElementById('cinema-cover');
    const cinemaTitle = document.getElementById('cinema-title');
    const cinemaTitleText = document.getElementById('cinema-title-text');
    const cinemaArtist = document.getElementById('cinema-artist');
    const cinemaAlbum = document.getElementById('cinema-album');
    const cinemaTimeCurr = document.getElementById('cinema-time-curr');
    const cinemaTimeDur = document.getElementById('cinema-time-dur');
    const cinemaSeekSlider = document.getElementById('cinema-seek-slider');
    const cinemaLyrics = document.getElementById('cinema-lyrics');

    if (cinemaLyrics) {
        const handleManualUserScroll = () => {
            isUserScrollingCinema = true;
            clearTimeout(userScrollTimer);
            userScrollTimer = setTimeout(() => {
                isUserScrollingCinema = false;
                const activeEl = cinemaLyrics.querySelector('.cinema-lyric-line.active');
                if (activeEl) scrollCinemaActiveLyric(activeEl);
            }, 2500);
        };
        cinemaLyrics.addEventListener('wheel', handleManualUserScroll, { passive: true });
        cinemaLyrics.addEventListener('touchmove', handleManualUserScroll, { passive: true });
    }

    const cinemaPlay = document.getElementById('cinema-play');
    const cinemaPrev = document.getElementById('cinema-prev');
    const cinemaNext = document.getElementById('cinema-next');

    // Cinema: Modo Vinilo únicamente (sin reproductor de vídeo Jellyfin)
    const cinemaVinylWrap = document.getElementById('cinema-vinyl-wrap');


    // Radio Elements & Engine
    const liveRadioAudio = document.getElementById('live-radio-audio');
    const radioPlayerBar = document.getElementById('radio-player-bar');
    const radioBarName = document.getElementById('radio-bar-name');
    const radioBarDial = document.getElementById('radio-bar-dial');
    const radioBarLogo = document.getElementById('radio-bar-logo');
    const radioBtnPlay = document.getElementById('radio-btn-play');
    const radioWaves = document.getElementById('radio-waves');
    const radioBtnMute = document.getElementById('radio-btn-mute');
    const radioVolumeSlider = document.getElementById('radio-volume-slider');
    const radioBtnClose = document.getElementById('radio-btn-close');
    let currentPlayingRadio = null;
    let nowPlayingPollInterval = null;

    const radioStations = [
        {
            id: 'hitfm',
            name: 'HIT FM',
            slogan: 'Nº 1 en Hits Internacionales',
            genre: 'Pop / Dance / Hits',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/hitfm.svg',
            webUrl: 'https://www.hitfm.es/',
            streamUrl: 'https://hitfm.kissfmradio.cires21.com/hitfm.mp3'
        },
        {
            id: 'locafm',
            name: 'LOCA FM',
            slogan: 'La Radio de la Música Electrónica',
            genre: 'Dance / House / EDM',
            quality: '160 kbps HD',
            logoUrl: 'img/radios/locafm.svg',
            webUrl: 'https://locafm.com/',
            streamUrl: 'http://s3.we4stream.com:8045/live'
        },
        {
            id: 'los40',
            name: 'LOS40',
            slogan: 'Todos Los Éxitos',
            genre: 'Pop / Radiofórmula',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/los40.svg',
            webUrl: 'https://los40.com/',
            streamUrl: 'https://playerservices.streamtheworld.com/api/livestream-redirect/LOS40.mp3'
        },
        {
            id: 'kissfm',
            name: 'KISS FM',
            slogan: 'Lo Mejor de los 80 y 90 hasta Hoy',
            genre: 'Hits 80s / 90s / 2000s',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/kissfm.svg',
            webUrl: 'https://www.kissfm.es/',
            streamUrl: 'https://kissfm.kissfmradio.cires21.com/kissfm.mp3'
        },
        {
            id: 'locafmremember',
            name: 'LOCA FM REMEMBER',
            slogan: 'Lo Mejor del Dance y Remember 90s & 2000s',
            genre: 'Dance 90s / 2000s / Remember',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/locafm.svg',
            webUrl: 'https://locafm.com/',
            streamUrl: 'http://s02.fjperezdj.com:8035/live'
        },
        {
            id: 'sunshinelive90s',
            name: 'SUNSHINE LIVE 90er',
            slogan: 'Eurodance, Rave & 90s Club Classics',
            genre: 'Eurodance / 90s Dance',
            quality: '192 kbps HD',
            logoUrl: 'img/radios/sunshinelive.svg',
            webUrl: 'https://www.sunshine-live.de/',
            streamUrl: 'http://stream.sunshine-live.de/90er/mp3-128'
        },
        {
            id: 'cadena100',
            name: 'CADENA 100',
            slogan: 'La Mejor Variedad Musical',
            genre: 'Pop / Rock / Adult',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/cadena100.svg',
            webUrl: 'https://www.cadena100.es/',
            streamUrl: 'http://cadena100-streamers-mp3.flumotion.com/cope/cadena100.mp3'
        },
        {
            id: 'rockfm',
            name: 'ROCK FM',
            slogan: '50 Minutos de Rock Sin Pausa',
            genre: 'Classic Rock / Hard Rock',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/rockfm.svg',
            webUrl: 'https://www.rockfm.fm/',
            streamUrl: 'http://flucast10-o-cloud.flumotion.com/cope/rockfm-low.mp3'
        },
        {
            id: 'los40classic',
            name: 'LOS40 CLASSIC',
            slogan: 'Los Números 1 de Tu Vida',
            genre: 'Clásicos 70s / 80s / 90s',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/los40classic.svg',
            webUrl: 'https://los40.com/los40_classic/',
            streamUrl: 'https://playerservices.streamtheworld.com/api/livestream-redirect/LOS40_CLASSIC.mp3'
        },
        {
            id: 'ibizaglobal',
            name: 'IBIZA GLOBAL RADIO',
            slogan: 'From Ibiza to the World',
            genre: 'Deep House / Chillout',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/ibizaglobal.svg',
            webUrl: 'https://ibizaglobalradio.com/',
            streamUrl: 'http://ibizaglobalradio.streaming-pro.com:8024/'
        },
        {
            id: 'europafm',
            name: 'EUROPA FM',
            slogan: 'Los Éxitos de Hoy y el Mejor Pop',
            genre: 'Pop / Rock / Éxitos',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/europafm.svg',
            webUrl: 'https://www.europafm.com/',
            streamUrl: 'https://liveradio.ondacero.es/live/europafm.mp3'
        },
        {
            id: 'megastar',
            name: 'MEGASTAR FM',
            slogan: 'Solo Temazos',
            genre: 'Urban / Reggaeton / Pop',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/megastar.svg',
            webUrl: 'https://www.megastar.fm/',
            streamUrl: 'http://flucast35-h-cloud.flumotion.com/cope/megastar.mp3'
        },
        {
            id: 'cadenadial',
            name: 'CADENA DIAL',
            slogan: 'Lo Mejor de Nuestra Música',
            genre: 'Pop en Español',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/cadenadial.svg',
            webUrl: 'https://cadenadial.com/',
            streamUrl: 'https://playerservices.streamtheworld.com/api/livestream-redirect/CADENADIAL.mp3'
        },
        {
            id: 'radiole',
            name: 'RADIOLÉ',
            slogan: 'La Alegría de la Música Española',
            genre: 'Flamenco / Copla / Pop',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/radiole.svg',
            webUrl: 'https://cadenaser.com/radiole/',
            streamUrl: 'https://playerservices.streamtheworld.com/api/livestream-redirect/RADIOLE.mp3'
        },
        {
            id: 'flaixbac',
            name: 'FLAIXBAC',
            slogan: 'Els Èxits del Moment',
            genre: 'Pop / Dance / Català',
            quality: '128 kbps HD',
            logoUrl: 'img/radios/flaixbac.svg',
            webUrl: 'https://flaixbac.cat/',
            streamUrl: 'https://stream.flaixbac.cat/icecast'
        }
    ];

    const playlistIcons = {
        'Música viejuna': 'fa-radio',
        'Siglo XXI': 'fa-rocket',
        'Dance': 'fa-headphones',
        'Española': 'fa-guitar',
        'Música latina': 'fa-fire',
        'Radio': 'fa-tower-broadcast',
        'Éxitos España': 'fa-trophy'
    };

    const btnOpenSidebar = document.getElementById('btn-open-sidebar');
    const btnCloseSidebar = document.getElementById('btn-close-sidebar');
    const sidebarDrawer = document.getElementById('sidebar-drawer');
    const sidebarBackdrop = document.getElementById('sidebar-backdrop');
    const sidebarActiveChip = document.getElementById('sidebar-active-chip');

    function updateSidebarActiveBadge(tabName) {
        if (!sidebarActiveChip) return;
        const iconClass = playlistIcons[tabName] || 'fa-compact-disc';
        sidebarActiveChip.innerHTML = `<i class="fa-solid ${iconClass}"></i> ${tabName}`;
    }

    function openSidebar() {
        if (sidebarDrawer) sidebarDrawer.classList.add('open');
        if (sidebarBackdrop) sidebarBackdrop.classList.add('open');
        document.body.classList.add('sidebar-open');
    }

    function closeSidebar() {
        if (sidebarDrawer) sidebarDrawer.classList.remove('open');
        if (sidebarBackdrop) sidebarBackdrop.classList.remove('open');
        document.body.classList.remove('sidebar-open');
    }

    if (btnOpenSidebar) btnOpenSidebar.addEventListener('click', openSidebar);
    if (btnCloseSidebar) btnCloseSidebar.addEventListener('click', closeSidebar);
    if (sidebarBackdrop) sidebarBackdrop.addEventListener('click', closeSidebar);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && sidebarDrawer && sidebarDrawer.classList.contains('open')) {
            closeSidebar();
        }
    });


    let serverPlaybackHistory = {};
    let playbackHistoryLoadedPromise = null;

    function fetchPlaybackHistory() {
        const req = fetch('/api/playback/history', { cache: 'no-store' })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
                if (data && typeof data === 'object') {
                    // Fusionar manteniendo cualquier registro local más reciente en vuelo
                    const merged = { ...data };
                    for (const [tid, localInfo] of Object.entries(serverPlaybackHistory)) {
                        const remoteInfo = merged[tid];
                        if (!remoteInfo) {
                            merged[tid] = localInfo;
                        } else if ((localInfo.lastPlayed || 0) > (remoteInfo.lastPlayed || 0)) {
                            const unionPools = Array.from(new Set([
                                ...(Array.isArray(remoteInfo.playlists) ? remoteInfo.playlists : []),
                                ...(Array.isArray(localInfo.playlists) ? localInfo.playlists : [])
                            ]));
                            merged[tid] = {
                                ...remoteInfo,
                                ...localInfo,
                                playCount: Math.max(remoteInfo.playCount || 0, localInfo.playCount || 0),
                                playlists: unionPools
                            };
                        }
                    }
                    serverPlaybackHistory = merged;
                }
                return serverPlaybackHistory;
            })
            .catch(() => serverPlaybackHistory);
        playbackHistoryLoadedPromise = req;
        return req;
    }

    // Refrescar historial en segundo plano cuando la pestaña vuelve a primer plano (sincronización multi-dispositivo)
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            fetchPlaybackHistory();
        }
    });

    // Load initial data
    updateSidebarActiveBadge(currentTab);
    fetchPlaybackHistory();
    fetchPlaylists();
    renderQuickPills();

    function sanitizePlaylistTracks(playlists) {
        if (!playlists) return playlists;
        for (const [cat, tracks] of Object.entries(playlists)) {
            if (Array.isArray(tracks)) {
                tracks.forEach(track => {
                    if (track) {
                        track.playlistName = track.playlistName || cat;
                        if (track.title) {
                            track.rawTitle = track.rawTitle || track.title;
                            track.displayTitle = cleanDisplayTitle(track.title, track.artist);
                            track.title = track.displayTitle;
                        }
                    }
                });
            }
        }
        return playlists;
    }

    function fetchPlaylists() {
        fetch('/api/playlists', { cache: 'no-store' })
            .then(res => {
                if (res.status === 401) {
                    window.location.href = '/login.html';
                    throw new Error('No autenticado');
                }
                return res.json();
            })
            .then(data => {
                if (data && data.error === 'No autenticado') {
                    window.location.href = '/login.html';
                    return;
                }
                allPlaylists = sanitizePlaylistTracks(data);
                updateTabBadges();
                updatePartyDjButtonLabel();
                renderSongs();
                Promise.resolve(playbackHistoryLoadedPromise).finally(() => {
                    handleAutoStartUrl();
                });
            })
            .catch(err => {
                console.error('Error cargando playlists:', err);
                if (resultsCountText) resultsCountText.textContent = 'Error conectando con el servidor';
            });
    }

    function updateTabBadges() {
        const badgeMap = {
            'Música viejuna': 'badge-viejuna',
            'Siglo XXI': 'badge-siglo',
            'Dance': 'badge-dance',
            'Española': 'badge-espanola',
            'Música latina': 'badge-latina'
        };

        for (const [key, badgeId] of Object.entries(badgeMap)) {
            const el = document.getElementById(badgeId);
            if (el && allPlaylists[key]) {
                el.textContent = allPlaylists[key].length;
            }
        }

        const rBadge = document.getElementById('badge-radio');
        if (rBadge) rBadge.textContent = radioStations.length;

        // Badge de Éxitos España
        fetch('/api/retro-hits/catalog')
            .then(res => res.json())
            .then(d => {
                const bRetro = document.getElementById('badge-retro');
                if (bRetro && d.summary) {
                    bRetro.textContent = d.summary.totalMissing;
                    bRetro.title = `${d.summary.totalMissing} canciones faltantes de ${d.summary.totalHits} éxitos en España`;
                }
            }).catch(() => {});
    }

    function selectPlaylistTab(tabName) {
        currentTab = tabName;
        document.querySelectorAll('.tab-button').forEach(b => {
            if (b.getAttribute('data-tab') === tabName) {
                b.classList.add('active');
            } else {
                b.classList.remove('active');
            }
        });
        updateSidebarActiveBadge(tabName);
    }

    function getSortKey(str) {
        if (!str) return '';
        return str.replace(/^[(\[\s.'"…-]+/, '').toLowerCase();
    }

    // Orden aleatorio pero ESTABLE dentro de la sesión: cada canción recibe un valor al
    // azar la primera vez que se ordena, y se reutiliza después. Así filtrar o cambiar de
    // pestaña no reordena todo el rato, pero cada vez que abres la app ves un orden distinto
    // en vez de las mismas carátulas siempre en el mismo sitio (alfabético por título).
    const randomSortCache = new Map();
    function getRandomSortValue(track) {
        const key = `${track.artist}__${track.title}`;
        if (!randomSortCache.has(key)) {
            randomSortCache.set(key, Math.random());
        }
        return randomSortCache.get(key);
    }
    function reshuffleRandomSort() {
        randomSortCache.clear();
    }

    function sortTracks(tracks) {
        const sorted = [...tracks];
        sorted.sort((a, b) => {
            let valA, valB;
            if (sortBy === 'random') {
                valA = getRandomSortValue(a);
                valB = getRandomSortValue(b);
            } else if (sortBy === 'title') {
                valA = getSortKey(a.title);
                valB = getSortKey(b.title);
            } else if (sortBy === 'artist') {
                valA = (a.artist || '').toLowerCase();
                valB = (b.artist || '').toLowerCase();
            } else if (sortBy === 'releaseDate') {
                valA = a.releaseDate || '0000-00-00';
                valB = b.releaseDate || '0000-00-00';
            } else if (sortBy === 'duration') {
                valA = a.durationMs || 0;
                valB = b.durationMs || 0;
            }

            if (valA < valB) return sortAsc ? -1 : 1;
            if (valA > valB) return sortAsc ? 1 : -1;
            return 0;
        });
        return sorted;
    }

    function renderQuickPills() {
        if (!quickPillsBar) return;
        quickPillsBar.innerHTML = '';

        if (currentTab === 'Radio') {
            const radioPills = [
                { id: 'all', label: 'Todas las emisoras', icon: 'fa-layer-group' },
                { id: 'pop', label: 'Pop & Top Hits', icon: 'fa-fire' },
                { id: 'dance', label: 'Dance & Electrónica', icon: 'fa-headphones' },
                { id: 'rock', label: 'Rock', icon: 'fa-guitar' },
                { id: 'spanish', label: 'Música en Español', icon: 'fa-earth-europe' }
            ];

            radioPills.forEach(p => {
                const btn = document.createElement('button');
                btn.className = activeQuickPill === p.id ? 'pill-btn active' : 'pill-btn';
                btn.innerHTML = `<i class="fa-solid ${p.icon}"></i> ${p.label}`;
                btn.addEventListener('click', () => {
                    activeQuickPill = p.id;
                    renderQuickPills();
                    renderRadioStations();
                });
                quickPillsBar.appendChild(btn);
            });
            return;
        }

        // Playlist Pills (Decades & Features)
        const playlistPills = [
            { id: 'all', label: 'Todas', icon: 'fa-layer-group' },
            { id: '60s-70s', label: '60s & 70s' },
            { id: '80s', label: '80s' },
            { id: '90s', label: '90s' },
            { id: '2000s', label: '2000s' },
            { id: '2010s', label: '2010s+' }
        ];

        playlistPills.forEach(p => {
            const btn = document.createElement('button');
            btn.className = activeQuickPill === p.id ? 'pill-btn active' : 'pill-btn';
            btn.innerHTML = p.icon ? `<i class="fa-solid ${p.icon}"></i> ${p.label}` : p.label;
            btn.addEventListener('click', () => {
                activeQuickPill = p.id;
                renderQuickPills();
                renderSongs();
            });
            quickPillsBar.appendChild(btn);
        });

        const divider = document.createElement('div');
        divider.className = 'pill-divider';
        quickPillsBar.appendChild(divider);

        const featurePills = [
            { id: 'analysis', label: 'Con Análisis', icon: 'fa-microscope' },
            { id: 'lyrics', label: 'Con Letra', icon: 'fa-microphone' }
        ];

        featurePills.forEach(p => {
            const btn = document.createElement('button');
            btn.className = activeQuickPill === p.id ? 'pill-btn pill-feature active' : 'pill-btn pill-feature';
            btn.innerHTML = `<i class="fa-solid ${p.icon}"></i> ${p.label}`;
            btn.addEventListener('click', () => {
                activeQuickPill = p.id;
                renderQuickPills();
                renderSongs();
            });
            quickPillsBar.appendChild(btn);
        });
    }

    function matchQuickPill(track) {
        if (activeQuickPill === 'all') return true;
        if (activeQuickPill === 'analysis') return track.hasAnalysis === true;
        if (activeQuickPill === 'lyrics') return track.hasLyrics === true;

        let yr = null;
        if (track.releaseYear) yr = parseInt(track.releaseYear, 10);
        else if (track.releaseDate) {
            const p = track.releaseDate.split('-');
            yr = parseInt(p[0], 10);
        }

        if (!yr || isNaN(yr)) return false;

        if (activeQuickPill === '60s-70s') return yr >= 1950 && yr < 1980;
        if (activeQuickPill === '80s') return yr >= 1980 && yr < 1990;
        if (activeQuickPill === '90s') return yr >= 1990 && yr < 2000;
        if (activeQuickPill === '2000s') return yr >= 2000 && yr < 2010;
        if (activeQuickPill === '2010s') return yr >= 2010;

        return true;
    }

    // ==========================================================================
    // 📻 Live Radio Engine
    // ==========================================================================
    async function updateLiveRadioMetadata() {
        if (!currentPlayingRadio || !liveRadioAudio || liveRadioAudio.paused) return;
        const requestedStation = currentPlayingRadio;
        try {
            const res = await fetch(`/api/radio/now-playing?id=${encodeURIComponent(requestedStation.id)}&streamUrl=${encodeURIComponent(requestedStation.streamUrl)}`);
            // Si el usuario cambió de emisora mientras la petición estaba en vuelo, descartar
            // esta respuesta desactualizada en vez de pisar el "now playing" de la nueva.
            if (currentPlayingRadio !== requestedStation) return;
            if (res.ok) {
                const data = await res.json();
                if (currentPlayingRadio !== requestedStation) return;
                if (data.nowPlaying && radioBarDial) {
                    radioBarDial.innerHTML = `<i class="fa-solid fa-music" style="color:var(--spotify-green);"></i> ${escapeHtml(data.nowPlaying)}`;
                }
            }
        } catch(e) {}
    }

    function playRadioStation(station) {
        if (!liveRadioAudio) return;
        
        // Stop music player if playing
        if (mainMusicAudio && !mainMusicAudio.paused) {
            mainMusicAudio.pause();
            if (musicPlayerBar) musicPlayerBar.style.display = 'none';
        }

        if (currentPlayingRadio && currentPlayingRadio.id === station.id && !liveRadioAudio.paused) {
            liveRadioAudio.pause();
            updateRadioBarState(false);
            renderRadioStations();
            return;
        }

        currentPlayingRadio = station;
        liveRadioAudio.src = station.streamUrl;
        liveRadioAudio.volume = radioVolumeSlider ? parseFloat(radioVolumeSlider.value) : 0.85;
        liveRadioAudio.play().then(() => {
            updateRadioBarState(true);
        }).catch(err => {
            console.error('Error reproduciendo streaming de radio:', err);
            updateRadioBarState(false);
        });

        if (radioPlayerBar) radioPlayerBar.style.display = 'block';
        if (radioBarName) radioBarName.textContent = station.name;
        if (radioBarDial) radioBarDial.textContent = station.slogan;
        if (radioBarLogo) radioBarLogo.innerHTML = `<img src="${station.logoUrl}" style="width:100%;height:100%;object-fit:cover;border-radius:12px;">`;

        if (nowPlayingPollInterval) clearInterval(nowPlayingPollInterval);
        nowPlayingPollInterval = setInterval(updateLiveRadioMetadata, 15000);
        updateLiveRadioMetadata();
        renderRadioStations();
    }

    function updateRadioBarState(isPlaying) {
        if (radioBtnPlay) {
            radioBtnPlay.innerHTML = isPlaying ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
        }
        if (radioWaves) {
            if (isPlaying) radioWaves.classList.add('playing');
            else radioWaves.classList.remove('playing');
        }
    }

    if (radioBtnPlay) {
        radioBtnPlay.addEventListener('click', () => {
            if (!liveRadioAudio) return;
            if (liveRadioAudio.paused) {
                liveRadioAudio.play();
                updateRadioBarState(true);
            } else {
                liveRadioAudio.pause();
                updateRadioBarState(false);
            }
            renderRadioStations();
        });
    }

    if (radioVolumeSlider && liveRadioAudio) {
        radioVolumeSlider.addEventListener('input', (e) => {
            liveRadioAudio.volume = parseFloat(e.target.value);
            if (radioBtnMute) {
                radioBtnMute.innerHTML = liveRadioAudio.volume === 0 ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
            }
        });
    }

    if (radioBtnMute && liveRadioAudio) {
        radioBtnMute.addEventListener('click', () => {
            liveRadioAudio.muted = !liveRadioAudio.muted;
            radioBtnMute.innerHTML = liveRadioAudio.muted ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
        });
    }

    if (radioBtnClose && liveRadioAudio && radioPlayerBar) {
        radioBtnClose.addEventListener('click', () => {
            liveRadioAudio.pause();
            liveRadioAudio.src = '';
            currentPlayingRadio = null;
            if (nowPlayingPollInterval) clearInterval(nowPlayingPollInterval);
            radioPlayerBar.style.display = 'none';
            renderRadioStations();
        });
    }



    function renderRadioStations() {
        currentSectionTitle.innerHTML = `<i class="fa-solid fa-tower-broadcast" style="color: var(--spotify-green);"></i> Radio en Directo - Emisoras de España`;
        
        let filtered = radioStations;
        if (activeQuickPill !== 'all') {
            if (activeQuickPill === 'pop') filtered = filtered.filter(st => st.genre.toLowerCase().includes('pop') || st.genre.toLowerCase().includes('hits'));
            else if (activeQuickPill === 'dance') filtered = filtered.filter(st => st.genre.toLowerCase().includes('dance') || st.genre.toLowerCase().includes('edm') || st.genre.toLowerCase().includes('house') || st.genre.toLowerCase().includes('club'));
            else if (activeQuickPill === 'rock') filtered = filtered.filter(st => st.genre.toLowerCase().includes('rock'));
            else if (activeQuickPill === 'spanish') filtered = filtered.filter(st => st.genre.toLowerCase().includes('español') || st.genre.toLowerCase().includes('flamenco') || st.genre.toLowerCase().includes('català'));
        }
        const q = (quickFilterQuery || searchQuery || '').trim().toLowerCase();
        if (q) {
            filtered = filtered.filter(st => 
                st.name.toLowerCase().includes(q) || 
                st.genre.toLowerCase().includes(q) || 
                st.slogan.toLowerCase().includes(q)
            );
        }

        resultsCountText.textContent = `${filtered.length} emisoras en directo`;
        songsGrid.className = viewMode === 'list' ? 'songs-grid view-list-mode' : 'songs-grid';
        songsGrid.innerHTML = '';

        if (filtered.length === 0) {
            songsGrid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 60px 20px; color: var(--text-muted);">
                    <i class="fa-solid fa-tower-broadcast" style="font-size: 3rem; margin-bottom: 16px; opacity: 0.3;"></i>
                    <p>No se encontraron emisoras de radio que coincidan con la búsqueda.</p>
                </div>
            `;
            return;
        }

        filtered.forEach(st => {
            const isPlaying = currentPlayingRadio && currentPlayingRadio.id === st.id && liveRadioAudio && !liveRadioAudio.paused;
            const card = document.createElement('div');
            card.className = isPlaying ? 'radio-card playing' : 'radio-card';

            card.innerHTML = `
                <div class="radio-card-cover">
                    <div class="live-badge-overlay">
                        <span class="live-dot"></span> EN VIVO
                    </div>
                    <img src="${st.logoUrl}" alt="${st.name}" class="radio-card-logo-img" onerror="this.src='img/radios/hitfm.svg';">
                    <div class="play-overlay">
                        <div class="play-button-icon" style="background: ${isPlaying ? '#ef4444' : 'var(--spotify-green)'}; color: #fff;">
                            <i class="fa-solid ${isPlaying ? 'fa-pause' : 'fa-play'}"></i>
                        </div>
                    </div>
                </div>
                <div class="song-info">
                    <div class="radio-station-title">${st.name}</div>
                    <div class="radio-station-slogan" title="${st.slogan}">${st.slogan}</div>
                    <div class="radio-meta-pills">
                        <span class="badge-pill badge-duration">
                            <i class="fa-solid fa-music"></i> ${st.genre}
                        </span>
                        <span class="badge-pill badge-date">
                            <i class="fa-solid fa-tower-cell"></i> ${st.quality}
                        </span>
                    </div>
                    <div class="radio-card-footer">
                        <button class="btn-radio-listen" title="${isPlaying ? 'Pausar Emisora' : 'Escuchar en Directo'}">
                            <i class="fa-solid ${isPlaying ? 'fa-pause' : 'fa-play'}"></i> ${isPlaying ? 'Pausar' : 'Escuchar'}
                        </button>
                        <a href="${st.webUrl}" target="_blank" rel="noopener noreferrer" class="btn-radio-web" title="Visitar web oficial de ${st.name}">
                            <i class="fa-solid fa-arrow-up-right-from-square"></i> Web
                        </a>
                    </div>
                </div>
            `;

            card.addEventListener('click', (e) => {
                if (e.target.closest('.btn-radio-web')) return;
                playRadioStation(st);
            });

            songsGrid.appendChild(card);
        });
    }

    // ==========================================================================
    // ⚡ Motor de Precarga Proactiva (Audio + Subtítulos/Letras de la siguiente canción)
    // ==========================================================================
    const preloadedDetailsCache = new Map();
    const nextTrackAudioPreloader = new Audio();
    nextTrackAudioPreloader.preload = 'auto';
    nextTrackAudioPreloader.volume = 0;

    function getTrackPreloadKey(track) {
        if (!track) return '';
        return `${normalizeText(track.artist)}__${normalizeText(track.rawTitle || track.title)}`;
    }

    function triggerPreloadNextTracks() {
        if (!activePlaylistQueue || activePlaylistQueue.length <= 1) return;

        const nextIndex = (currentQueueIndex + 1) % activePlaylistQueue.length;
        const nextTrack = activePlaylistQueue[nextIndex];
        if (!nextTrack) return;

        // 1. Precarga silenciosa del audio en memoria/buffer del navegador (Zero Latency)
        const nextUrl = nextTrack.audioUrl || (nextTrack.videoItem ? nextTrack.videoItem.streamUrl : null) || nextTrack.videoPath;
        if (nextUrl && nextTrackAudioPreloader.src !== nextUrl) {
            nextTrackAudioPreloader.src = nextUrl;
            nextTrackAudioPreloader.load();
        }

        // 2. Precarga de carátula
        if (nextTrack.coverUrl) {
            const img = new Image();
            img.src = nextTrack.coverUrl;
        }

        // 3. Precarga anticipada de letras sincronizadas y análisis de las próximas pistas (Buffer de 3 temas)
        for (let i = 1; i <= Math.min(3, activePlaylistQueue.length - 1); i++) {
            const queueIdx = (currentQueueIndex + i) % activePlaylistQueue.length;
            const qTrack = activePlaylistQueue[queueIdx];
            if (!qTrack) continue;
            const qKey = getTrackPreloadKey(qTrack);
            if (!preloadedDetailsCache.has(qKey)) {
                const qTitleQuery = qTrack.rawTitle || qTrack.title;
                fetch(`/api/track/detail?artist=${encodeURIComponent(qTrack.artist)}&title=${encodeURIComponent(qTitleQuery)}`)
                    .then(r => r.json())
                    .then(d => {
                        if (d) preloadedDetailsCache.set(qKey, d);
                    })
                    .catch(() => {});
            }
        }
    }

    // ==========================================================================
    // 🎵 Smart Music Playback Engine & Queue Management
    // ==========================================================================
    function playQueueTrack(track, modeLabel = null) {
        if (!track || !mainMusicAudio) return;
        
        // Registrar canción como escuchada en todos los pools activos en una sola llamada consolidada
        const effectivePlaylist = track.playlistName || (currentTab !== 'Radio' && currentTab !== 'Éxitos España' ? currentTab : null);
        const poolsToMark = [];
        if (effectivePlaylist) {
            track.playlistName = effectivePlaylist;
            poolsToMark.push(effectivePlaylist);
        }

        if (playbackMode === 'party_dj') {
            const partyKey = currentPartyPoolKey || 'global_party';
            if (!poolsToMark.includes(partyKey)) poolsToMark.push(partyKey);
            if (effectivePlaylist) {
                const subPoolKey = `${partyKey}_${normalizeText(effectivePlaylist)}`;
                if (!poolsToMark.includes(subPoolKey)) poolsToMark.push(subPoolKey);
            }
        } else if (playbackMode === 'search_shuffle' && currentSearchShufflePoolKey) {
            if (!poolsToMark.includes(currentSearchShufflePoolKey)) poolsToMark.push(currentSearchShufflePoolKey);
        }

        if (poolsToMark.length > 0) {
            markTrackAsPlayed(poolsToMark, track);
        }
        
        // Stop radio if playing
        if (liveRadioAudio && !liveRadioAudio.paused) {
            liveRadioAudio.pause();
            if (radioPlayerBar) radioPlayerBar.style.display = 'none';
            currentPlayingRadio = null;
            if (nowPlayingPollInterval) {
                clearInterval(nowPlayingPollInterval);
                nowPlayingPollInterval = null;
            }
        }

        currentPlayingSong = track;

        // Resetear de inmediato los contadores y deslizadores de tiempo para no mostrar residuos de la pista previa
        if (musicTimeCurr) musicTimeCurr.textContent = '0:00';
        if (cinemaTimeCurr) cinemaTimeCurr.textContent = '0:00';
        if (musicSeekSlider) musicSeekSlider.value = 0;
        if (cinemaSeekSlider) cinemaSeekSlider.value = 0;

        const estDurationSec = track.durationMs ? Math.round(track.durationMs / 1000) : 0;
        if (estDurationSec > 0) {
            if (musicTimeDur) musicTimeDur.textContent = formatTime(estDurationSec);
            if (cinemaTimeDur) cinemaTimeDur.textContent = formatTime(estDurationSec);
        }

        if (cinemaLyrics) {
            currentCinemaActiveLine = -1;
            cinemaLyrics.scrollTo({ top: 0, behavior: 'instant' });
        }

        // Liberar el preloader anticipado para evitar contención de socket o bloqueo de rango HTTP
        if (nextTrackAudioPreloader) {
            try {
                nextTrackAudioPreloader.pause();
                nextTrackAudioPreloader.removeAttribute('src');
                nextTrackAudioPreloader.load();
            } catch(e) {}
        }

        const playableUrl = track.audioUrl || (track.videoItem ? track.videoItem.streamUrl : null) || track.videoPath;
        if (playableUrl) {
            // Pausar y resetear limpiamente el reproductor antes de asignar la nueva pista
            try { mainMusicAudio.pause(); } catch(e){}
            try { mainMusicAudio.currentTime = 0; } catch(e){}

            let resolvedUrl = playableUrl;
            try { resolvedUrl = new URL(playableUrl, window.location.href).href; } catch(e){}

            if (mainMusicAudio.src !== resolvedUrl && mainMusicAudio.src !== playableUrl) {
                mainMusicAudio.src = playableUrl;
                mainMusicAudio.load();
            }

            mainMusicAudio.volume = musicVolSlider ? parseFloat(musicVolSlider.value) : 0.85;

            // Iniciar reproducción con reintento automático ante AbortError (cambio de pista en vuelo)
            const attemptPlay = (retriesLeft = 3) => {
                const playPromise = mainMusicAudio.play();
                if (playPromise !== undefined) {
                    playPromise.then(() => {
                        remoteAutoplayBlocked = false;
                        if (currentPlayingSong === track) {
                            updateMusicBarState(true);
                        }
                    }).catch(err => {
                        console.warn('[Audio Playback] play() pospuesto o bloqueado:', err.name, err.message);
                        if (currentPlayingSong !== track) return;

                        if (err.name === 'NotAllowedError') {
                            remoteAutoplayBlocked = true;
                            updateMusicBarState(false);
                        } else if (err.name === 'AbortError' && retriesLeft > 0) {
                            setTimeout(() => {
                                if (currentPlayingSong === track) attemptPlay(retriesLeft - 1);
                            }, 100);
                        } else {
                            updateMusicBarState(false);
                        }
                    });
                }
            };

            attemptPlay(3);

            // Transmisión a Chromecast si está conectado
            if (isCastConnected) {
                if (window.cast && cast.framework && cast.framework.CastContext.getInstance().getCurrentSession()) {
                    loadCurrentTrackOnCast();
                } else {
                    makeCurrentSrcCastable();
                }
            }
        } else {
            console.log('Track has no audio file in library:', track.title);
            // 🛑 Limpiar src y pausar inmediatamente para no reproducir jamás la pista previa
            mainMusicAudio.pause();
            mainMusicAudio.src = '';
            mainMusicAudio.removeAttribute('src');
            updateMusicBarState(false);

            // 🚀 Auto-descarga bajo demanda de la versión de estudio
            showSyncNotification(`⏳ Descargando versión de estudio para "${track.title}"...`);
            autoDownloadMissingTrack(track);
        }

        // Update Floating Player Bar
        if (musicPlayerBar) musicPlayerBar.style.display = 'block';
        if (musicBarCover) musicBarCover.src = track.coverUrl || 'img/radios/hitfm.svg';
        if (musicBarTitle) musicBarTitle.textContent = cleanDisplayTitle(track.title, track.artist);
        if (musicBarArtist) musicBarArtist.textContent = track.artist;
        if (musicBarMode) {
            if (modeLabel) {
                musicBarMode.innerHTML = `<i class="fa-solid fa-shuffle"></i> ${modeLabel}`;
            } else if (playbackMode === 'search_shuffle') {
                musicBarMode.innerHTML = `<i class="fa-solid fa-shuffle"></i> Búsqueda: "${currentSearchShuffleLabel || 'Resultados'}"`;
            } else if (playbackMode === 'playlist_shuffle') {
                musicBarMode.innerHTML = `<i class="fa-solid fa-shuffle"></i> ${currentTab}`;
            } else if (playbackMode === 'party_dj') {
                const sourceBadge = track.playlistName ? ` • <span class="party-source-badge">${track.playlistName}</span>` : '';
                const progress = activePlaylistQueue && activePlaylistQueue.length > 0 ? ` (${currentQueueIndex + 1}/${activePlaylistQueue.length})` : '';
                musicBarMode.innerHTML = `<i class="fa-solid fa-fire"></i> Modo Fiesta${sourceBadge}${progress}`;
            } else {
                musicBarMode.innerHTML = `<i class="fa-solid fa-play"></i> Canción`;
            }
        }

        // Update Cinema Overlay if open
        if (cinemaOverlay && cinemaOverlay.style.display === 'flex') {
            renderCinemaTrack(track);
        }

        renderSongs();
        triggerPreloadNextTracks();
    }

    function updateMusicBarState(isPlaying) {
        if (isPlaying) remoteAutoplayBlocked = false;
        if (musicBtnPlay) {
            musicBtnPlay.innerHTML = isPlaying ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
        }
        if (cinemaPlay) {
            cinemaPlay.innerHTML = isPlaying ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
        }
        scheduleRemoteStatePublish();
    }

    function playNextTrack() {
        if (playbackMode === 'playlist_shuffle' || playbackMode === 'party_dj' || playbackMode === 'search_shuffle') {
            if (activePlaylistQueue && activePlaylistQueue.length > 0) {
                const nextIdx = currentQueueIndex + 1;
                if (nextIdx < activePlaylistQueue.length) {
                    currentQueueIndex = nextIdx;
                    playQueueTrack(activePlaylistQueue[currentQueueIndex]);
                } else if (playbackMode === 'search_shuffle') {
                    startSearchShuffle(currentSearchShuffleLabel, currentSearchShuffleTracks);
                } else if (playbackMode === 'playlist_shuffle') {
                    const playlistName = currentPlayingSong?.playlistName || currentTab;
                    startPlaylistShuffle(playlistName);
                } else if (playbackMode === 'party_dj') {
                    startPartyDjMode(currentPartySelectedPlaylists);
                }
            }
        } else if (playbackMode === 'single' && activePlaylistQueue && activePlaylistQueue.length > 0 && currentQueueIndex + 1 < activePlaylistQueue.length) {
            currentQueueIndex++;
            playQueueTrack(activePlaylistQueue[currentQueueIndex]);
        } else {
            updateMusicBarState(false);
            renderSongs();
        }
    }

    function playPrevTrack() {
        if (!activePlaylistQueue || activePlaylistQueue.length === 0) return;
        currentQueueIndex = (currentQueueIndex - 1 + activePlaylistQueue.length) % activePlaylistQueue.length;
        playQueueTrack(activePlaylistQueue[currentQueueIndex]);
    }

    function handleCardPlayClick(song) {
        if (!song) return;

        // Si es la canción que ya está sonando, alternar pausa / reanudar
        if (currentPlayingSong && currentPlayingSong.title === song.title && currentPlayingSong.artist === song.artist) {
            if (isCastConnected && castRemotePlayerController) {
                castRemotePlayerController.playOrPause();
                renderSongs();
                return;
            }
            if (mainMusicAudio.paused) {
                if (!audioCtx) initAudioNormalizationGraph();
                else if (audioCtx.state === 'suspended') audioCtx.resume().catch(()=>{});
                mainMusicAudio.play();
                updateMusicBarState(true);
            } else {
                mainMusicAudio.pause();
                updateMusicBarState(false);
            }
            renderSongs();
            return;
        }

        // Si pulsa Play en otra canción: reproducir DE INMEDIATO esa canción (no ponerla a la cola)
        // y construir el resto de la cola excluyendo canciones ya reproducidas hoy o en el ciclo actual
        if (currentDisplayedTracks && currentDisplayedTracks.length > 0) {
            const clickedTid = getTrackUniqueId(song);
            const foundIdx = currentDisplayedTracks.findIndex(t => getTrackUniqueId(t) === clickedTid);
            if (foundIdx !== -1) {
                const otherTracks = currentDisplayedTracks.filter(t => getTrackUniqueId(t) !== clickedTid);
                const poolName = song.playlistName || (currentTab !== 'Radio' && currentTab !== 'Éxitos España' ? currentTab : 'Biblioteca');
                const { unplayed } = getUnplayedPool(poolName, otherTracks);
                const restShuffled = smartPrioritizedShuffle(unplayed);
                activePlaylistQueue = [song, ...restShuffled];
                currentQueueIndex = 0;
                playbackMode = 'playlist_shuffle';
                playQueueTrack(song);
                return;
            }
        }

        playbackMode = 'single';
        activePlaylistQueue = [song];
        currentQueueIndex = 0;
        playQueueTrack(song);
    }

    
    
    // ==========================================================================
    // 🛡️ Almacenamiento Seguro (Safe Storage con Fallback en Memoria para Edge/Chrome)
    // ==========================================================================
// ==========================================================================
    // ==========================================================================
    // 🔁 Sistema de Reproducción Aleatoria Sin Repeticiones (Persistente Centralizado)
    // ==========================================================================
    // 🎲 Motor de Aleatoriedad Real (Fisher-Yates) & Historial Sin Repeticiones
    // ==========================================================================
    function getTrackUniqueId(track) {
        if (!track) return '';
        return `${normalizeText(track.artist)}__${normalizeText(track.title)}`;
    }

    // Algoritmo Fisher-Yates (Knuth Shuffle): aleatoriedad matemática 100% uniforme e imparcial
    function fisherYatesShuffle(array) {
        const arr = [...array];
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }

    // Evita que suenen 2 canciones seguidas del mismo artista (efecto DJ inteligente)
    function smartDeclusterArtists(tracks) {
        if (!tracks || tracks.length <= 2) return tracks;
        const result = [tracks[0]];
        const remaining = tracks.slice(1);
        
        while (remaining.length > 0) {
            const prevArtist = normalizeText(result[result.length - 1].artist || '');
            let foundIdx = -1;
            
            for (let i = 0; i < remaining.length; i++) {
                const candArtist = normalizeText(remaining[i].artist || '');
                if (candArtist !== prevArtist) {
                    foundIdx = i;
                    break;
                }
            }
            
            if (foundIdx !== -1) {
                result.push(remaining.splice(foundIdx, 1)[0]);
            } else {
                result.push(remaining.shift());
            }
        }
        return result;
    }

    // Barajado ponderado inteligente: prioriza canciones que NUNCA se han escuchado (playCount = 0)
    // para asegurar que todo el catálogo se descubra a través de distintas sesiones y evitar la repetición.
    function smartPrioritizedShuffle(tracks) {
        if (!tracks || tracks.length <= 1) return tracks || [];
        
        const tierNeverHeard = [];
        const tierRarelyHeard = [];
        const tierOftenHeard = [];

        for (const t of tracks) {
            const tid = getTrackUniqueId(t);
            const count = (serverPlaybackHistory && serverPlaybackHistory[tid] && serverPlaybackHistory[tid].playCount) || 0;
            if (count === 0) {
                tierNeverHeard.push(t);
            } else if (count === 1) {
                tierRarelyHeard.push(t);
            } else {
                tierOftenHeard.push(t);
            }
        }

        const shuffledNever = fisherYatesShuffle(tierNeverHeard);
        const shuffledRare = fisherYatesShuffle(tierRarelyHeard);
        const shuffledOften = fisherYatesShuffle(tierOftenHeard);

        const combined = [...shuffledNever, ...shuffledRare, ...shuffledOften];
        return smartDeclusterArtists(combined);
    }

    function getLocalDateKeyMadrid(ts) {
        if (!ts) return '';
        try {
            const parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Europe/Madrid',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).formatToParts(new Date(ts));
            const get = (t) => (parts.find(p => p.type === t) || {}).value || '00';
            return `${get('year')}-${get('month')}-${get('day')}`;
        } catch(e) {
            const d = new Date(ts);
            const pad = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        }
    }

    function getUnplayedPool(playlistName, allTracks, extraPoolKeys = []) {
        const poolKey = 'played_pool_' + normalizeText(playlistName);
        const allPoolNames = [playlistName, ...(Array.isArray(extraPoolKeys) ? extraPoolKeys : [])].filter(Boolean);
        const playedSet = new Set();

        for (const pName of allPoolNames) {
            const k = 'played_pool_' + normalizeText(pName);
            try {
                const raw = safeStorage.getItem(k);
                const parsed = raw ? JSON.parse(raw) : [];
                if (Array.isArray(parsed)) {
                    parsed.forEach(id => { if (id) playedSet.add(id); });
                }
            } catch(e) {}
        }

        // Combinar con el historial centralizado del servidor y bloquear canciones ya reproducidas HOY
        const todayKey = getLocalDateKeyMadrid(Date.now());
        const playedTodaySet = new Set();
        if (serverPlaybackHistory && typeof serverPlaybackHistory === 'object') {
            for (const [tid, info] of Object.entries(serverPlaybackHistory)) {
                if (!info) continue;
                if (info.lastPlayed && getLocalDateKeyMadrid(info.lastPlayed) === todayKey) {
                    playedTodaySet.add(tid);
                }
                if (Array.isArray(info.playlists) && allPoolNames.some(p => info.playlists.includes(p))) {
                    playedSet.add(tid);
                }
            }
        }

        // Deduplicación estricta por ID único para evitar que canciones presentes
        // en múltiples listas (o añadidas dos veces) entren repetidas al pool
        const seenIds = new Set();
        const uniqueAllTracks = [];
        allTracks.forEach(t => {
            const tid = getTrackUniqueId(t);
            if (tid && !seenIds.has(tid)) {
                seenIds.add(tid);
                uniqueAllTracks.push(t);
            }
        });

        let unplayed = uniqueAllTracks.filter(t => {
            const tid = getTrackUniqueId(t);
            return !playedSet.has(tid) && !playedTodaySet.has(tid);
        });

        // Si ya han sonado todas las canciones del pool, reiniciamos el ciclo evitando repetir las de HOY si quedan otras
        if (unplayed.length === 0 && uniqueAllTracks.length > 0) {
            try { safeStorage.setItem(poolKey, JSON.stringify([])); } catch(e){}
            fetch('/api/playback/reset-pool', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ playlistName })
            }).catch(() => {});

            const notPlayedToday = uniqueAllTracks.filter(t => !playedTodaySet.has(getTrackUniqueId(t)));
            unplayed = notPlayedToday.length > 0 ? notPlayedToday : [...uniqueAllTracks];
            if (typeof showSyncNotification === 'function') {
                showSyncNotification(`🎉 ¡Has escuchado todas las canciones de ${playlistName}! Reiniciando ciclo.`);
            }
        }

        const playedCount = uniqueAllTracks.length - unplayed.length;
        return { unplayed, playedCount, total: uniqueAllTracks.length };
    }

    function markTrackAsPlayed(playlistNameOrList, track) {
        if (!playlistNameOrList || !track) return;
        const pools = (Array.isArray(playlistNameOrList) ? playlistNameOrList : [playlistNameOrList])
            .filter(p => typeof p === 'string' && p.trim().length > 0);
        if (pools.length === 0) return;

        const tid = getTrackUniqueId(track);
        if (!tid) return;

        for (const pName of pools) {
            const poolKey = 'played_pool_' + normalizeText(pName);
            let playedIds = [];
            try {
                const raw = safeStorage.getItem(poolKey);
                playedIds = raw ? JSON.parse(raw) : [];
            } catch(e) {
                playedIds = [];
            }
            if (!playedIds.includes(tid)) {
                playedIds.push(tid);
                try { safeStorage.setItem(poolKey, JSON.stringify(playedIds)); } catch(e){}
            }
        }

        const now = Date.now();
        if (!serverPlaybackHistory[tid]) {
            serverPlaybackHistory[tid] = {
                artist: track.artist,
                title: track.title,
                playCount: 1,
                lastPlayed: now,
                playlists: [...pools]
            };
        } else {
            const isRecentDuplicate = Math.abs(now - (serverPlaybackHistory[tid].lastPlayed || 0)) < 45000;
            if (!isRecentDuplicate) {
                serverPlaybackHistory[tid].playCount = (serverPlaybackHistory[tid].playCount || 0) + 1;
                serverPlaybackHistory[tid].lastPlayed = now;
            }
            if (!Array.isArray(serverPlaybackHistory[tid].playlists)) serverPlaybackHistory[tid].playlists = [];
            for (const pName of pools) {
                if (!serverPlaybackHistory[tid].playlists.includes(pName)) {
                    serverPlaybackHistory[tid].playlists.push(pName);
                }
            }
        }

        const isInternalPool = (p) => /^(global_party|party_mix_|search_)/i.test(p);
        const primaryPlaylist = pools.find(p => !isInternalPool(p)) || pools[0];

        // Sincronizar en segundo plano con el servidor central en una única petición consolidada
        fetch('/api/playback/mark-played', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                artist: track.artist,
                title: track.title,
                rawTitle: track.rawTitle,
                playlistName: primaryPlaylist,
                playlists: pools,
                coverUrl: track.coverUrl || null
            })
        }).catch(() => {});
    }

    // En el acceso público (pensado para móvil), la reproducción aleatoria abre directamente
    // el modo cine en pantalla completa/horizontal en vez de dejar solo la barra flotante.
    function maybeOpenCinemaForPublicShuffle() {
        if (!document.body.classList.contains('public-mode')) return;
        if (!activePlaylistQueue || activePlaylistQueue.length === 0) return;
        openCinemaMode(activePlaylistQueue[currentQueueIndex] || activePlaylistQueue[0], activePlaylistQueue);
        if (musicPlayerBar) musicPlayerBar.style.display = 'none';

        // El bloqueo de orientación solo lo permiten los navegadores en pantalla completa
        // real; si ya lo está, se intenta ya, si no, se espera al evento de que lo consiga
        // (best-effort: iOS Safari no soporta esta API en absoluto y se ignora sin error).
        const tryLockOrientation = () => {
            try {
                if (screen.orientation && screen.orientation.lock) {
                    screen.orientation.lock('landscape').catch(() => {});
                }
            } catch(e) {}
        };
        if (document.fullscreenElement) {
            tryLockOrientation();
        } else {
            document.addEventListener('fullscreenchange', function onFsChange() {
                document.removeEventListener('fullscreenchange', onFsChange);
                tryLockOrientation();
            });
        }
    }

    function startPlaylistShuffle(playlistName) {
        const tracks = allPlaylists[playlistName] || allPlaylists[currentTab] || [];
        if (tracks.length === 0) return;

        // Obtener canciones que NO han sonado aún en ninguna sesión
        const { unplayed, playedCount, total } = getUnplayedPool(playlistName, tracks);
        
        // Barajado ponderado inteligente: prioriza temas vírgenes (playCount 0) y separa artistas
        const shuffled = smartPrioritizedShuffle(unplayed);
        playbackMode = 'playlist_shuffle';
        activePlaylistQueue = shuffled;
        currentQueueIndex = 0;

        playQueueTrack(activePlaylistQueue[0], `${playlistName} (${playedCount + 1}/${total})`);
        maybeOpenCinemaForPublicShuffle();
    }

    function startSearchShuffle(queryLabel, tracks) {
        if (!tracks || tracks.length === 0) return;

        const poolKey = 'search_' + normalizeText(queryLabel);
        const { unplayed, playedCount, total } = getUnplayedPool(poolKey, tracks);
        
        // Barajado ponderado inteligente con separación de artista
        const shuffled = smartPrioritizedShuffle(unplayed);
        playbackMode = 'search_shuffle';
        activePlaylistQueue = shuffled;
        currentQueueIndex = 0;
        currentSearchShufflePoolKey = poolKey;
        currentSearchShuffleTracks = tracks;
        currentSearchShuffleLabel = queryLabel;

        playQueueTrack(activePlaylistQueue[0], `Búsqueda "${queryLabel}" (${playedCount + 1}/${total})`);
        maybeOpenCinemaForPublicShuffle();
    }

    if (btnPlaylistShuffle) {
        btnPlaylistShuffle.addEventListener('click', () => {
            if (currentTab === 'Radio' || currentTab === 'Éxitos España') return;

            const isGlobalSearch = searchQuery && searchQuery.trim().length > 0;
            const isQuickFilter = quickFilterQuery && quickFilterQuery.trim().length > 0;

            if ((isGlobalSearch || isQuickFilter) && currentDisplayedTracks && currentDisplayedTracks.length > 0) {
                const searchLabel = isGlobalSearch ? searchQuery.trim() : quickFilterQuery.trim();
                startSearchShuffle(searchLabel, currentDisplayedTracks);
            } else {
                startPlaylistShuffle(currentTab);
            }
        });
    }

    // ==========================================================================
    // 🎛️ MODO FIESTA CONFIGURABLE (Multi-lista inteligente)
    // ==========================================================================

    function getValidPartyPlaylistNames() {
        if (!allPlaylists || typeof allPlaylists !== 'object') return [];
        return Object.keys(allPlaylists).filter(name => {
            return name !== 'Radio' && 
                   name !== 'Éxitos España' && 
                   Array.isArray(allPlaylists[name]) && 
                   allPlaylists[name].length > 0;
        });
    }

    function getSavedPartyPlaylists() {
        const valid = getValidPartyPlaylistNames();
        try {
            const raw = safeStorage.getItem('party_selected_playlists');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    if (valid.length > 0) {
                        const filtered = parsed.filter(p => valid.includes(p));
                        if (filtered.length > 0) return filtered;
                    } else {
                        return parsed;
                    }
                }
            }
        } catch (e) {
            console.warn('Error leyendo party_selected_playlists:', e);
        }
        return valid.length > 0 ? [...valid] : ['Música viejuna', 'Siglo XXI', 'Dance', 'Española', 'Música latina'];
    }

    function savePartyPlaylists(list) {
        if (!Array.isArray(list)) return;
        safeStorage.setItem('party_selected_playlists', JSON.stringify(list));
        currentPartySelectedPlaylists = [...list];
        updatePartyDjButtonLabel();
    }

    function updatePartyDjButtonLabel() {
        const valid = getValidPartyPlaylistNames();
        const saved = getSavedPartyPlaylists();
        const isAll = valid.length > 0 && valid.every(v => saved.includes(v)) && saved.length >= valid.length;

        if (btnSmartDjLabel) {
            if (isAll) {
                btnSmartDjLabel.textContent = 'Modo Fiesta';
            } else if (saved.length === 0) {
                btnSmartDjLabel.textContent = 'Fiesta (0 listas)';
            } else if (saved.length === 1) {
                btnSmartDjLabel.textContent = `Fiesta (${saved[0]})`;
            } else {
                btnSmartDjLabel.textContent = `Fiesta (${saved.length} listas)`;
            }
        }

        if (btnSmartDj) {
            const titleText = isAll
                ? 'Modo Fiesta: Todas las listas en aleatorio inteligente'
                : `Modo Fiesta activo en: ${saved.join(' + ')}`;
            btnSmartDj.setAttribute('title', titleText);
        }
    }

    function getPlaylistMeta(name) {
        const norm = normalizeText(name);
        if (norm.includes('viejun') || norm.includes('clasic') || norm.includes('70') || norm.includes('80')) {
            return { icon: 'fa-solid fa-compact-disc', color: '#ffb300', desc: 'Clásicos y retro inolvidables' };
        }
        if (norm.includes('siglo') || norm.includes('xxi') || norm.includes('pop')) {
            return { icon: 'fa-solid fa-bolt', color: '#00d2ff', desc: 'Grandes éxitos modernos y pop' };
        }
        if (norm.includes('dance') || norm.includes('electro') || norm.includes('house')) {
            return { icon: 'fa-solid fa-headphones', color: '#ff007f', desc: 'Electrónica de club y ritmo bailable' };
        }
        if (norm.includes('espanol') || norm.includes('spanish')) {
            return { icon: 'fa-solid fa-guitar', color: '#ff7043', desc: 'Lo mejor del pop y rock en español' };
        }
        if (norm.includes('latin') || norm.includes('reggaeton') || norm.includes('bachata') || norm.includes('salsa')) {
            return { icon: 'fa-solid fa-fire', color: '#ffa000', desc: 'Sabor latino y fiesta bailable' };
        }
        return { icon: 'fa-solid fa-music', color: '#00d2ff', desc: 'Lista de reproducción musical' };
    }

    function renderPartyDropdownItems() {
        if (!partyDdList) return;
        const validLists = getValidPartyPlaylistNames();
        const saved = getSavedPartyPlaylists();

        partyDdList.innerHTML = '';

        if (validLists.length === 0) {
            partyDdList.innerHTML = '<div style="padding: 8px; text-align: center; color: var(--text-muted); font-size: 0.8rem;">Cargando listas...</div>';
            updatePartyDropdownSummary();
            return;
        }

        validLists.forEach(name => {
            const meta = getPlaylistMeta(name);
            const count = (allPlaylists[name] || []).length;
            const isChecked = saved.includes(name);

            const row = document.createElement('label');
            row.className = 'party-dd-row' + (isChecked ? ' selected' : '');
            row.innerHTML = `
                <div class="party-dd-left">
                    <input type="checkbox" class="party-dd-checkbox" data-playlist="${encodeURIComponent(name)}" ${isChecked ? 'checked' : ''}>
                    <span class="party-dd-icon" style="color: ${meta.color};"><i class="${meta.icon}"></i></span>
                    <span class="party-dd-name">${name}</span>
                </div>
                <span class="party-dd-count">${count}</span>
            `;

            const chk = row.querySelector('.party-dd-checkbox');
            chk.addEventListener('change', () => {
                if (chk.checked) {
                    row.classList.add('selected');
                } else {
                    row.classList.remove('selected');
                }
                const selected = getSelectedDropdownPlaylists();
                savePartyPlaylists(selected);
                updatePartyDropdownSummary();
            });

            partyDdList.appendChild(row);
        });

        updatePartyDropdownSummary();
    }

    function getSelectedDropdownPlaylists() {
        if (!partyDdList) return [];
        const checkboxes = partyDdList.querySelectorAll('.party-dd-checkbox:checked');
        const selected = [];
        checkboxes.forEach(cb => {
            const pName = decodeURIComponent(cb.getAttribute('data-playlist'));
            selected.push(pName);
        });
        return selected;
    }

    function updatePartyDropdownSummary() {
        const selected = getSelectedDropdownPlaylists();
        let totalTracks = 0;
        selected.forEach(p => {
            totalTracks += (allPlaylists[p] || []).length;
        });

        if (partyDdSummary) {
            partyDdSummary.textContent = `${selected.length} lista${selected.length === 1 ? '' : 's'} (${totalTracks.toLocaleString('es-ES')})`;
        }
        if (partyDdPlayBtn) {
            partyDdPlayBtn.disabled = selected.length === 0;
        }
    }

    function togglePartyDropdown(forceOpen = null) {
        if (!partyDropdownMenu) return;
        const isOpen = partyDropdownMenu.style.display !== 'none';
        const nextState = forceOpen !== null ? forceOpen : !isOpen;

        if (nextState) {
            openPartyDropdown();
        } else {
            closePartyDropdown();
        }
    }

    function openPartyDropdown() {
        if (!partyDropdownMenu) return;
        renderPartyDropdownItems();
        partyDropdownMenu.style.display = 'block';
        if (partyGearIcon) {
            partyGearIcon.classList.remove('fa-chevron-down');
            partyGearIcon.classList.add('fa-chevron-up');
        }
    }

    function closePartyDropdown() {
        if (!partyDropdownMenu) return;
        partyDropdownMenu.style.display = 'none';
        if (partyGearIcon) {
            partyGearIcon.classList.remove('fa-chevron-up');
            partyGearIcon.classList.add('fa-chevron-down');
        }
    }

    if (btnPartyConfig) {
        btnPartyConfig.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            togglePartyDropdown();
        });
    }

    if (btnSidebarPartyConfig) {
        btnSidebarPartyConfig.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openPartyDropdown();
            if (partyDropdownWrapper) {
                partyDropdownWrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        });
    }

    if (partyDdAll) {
        partyDdAll.addEventListener('click', () => {
            if (!partyDdList) return;
            partyDdList.querySelectorAll('.party-dd-row').forEach(row => {
                const chk = row.querySelector('.party-dd-checkbox');
                if (chk) chk.checked = true;
                row.classList.add('selected');
            });
            const selected = getSelectedDropdownPlaylists();
            savePartyPlaylists(selected);
            updatePartyDropdownSummary();
        });
    }

    if (partyDdNone) {
        partyDdNone.addEventListener('click', () => {
            if (!partyDdList) return;
            partyDdList.querySelectorAll('.party-dd-row').forEach(row => {
                const chk = row.querySelector('.party-dd-checkbox');
                if (chk) chk.checked = false;
                row.classList.remove('selected');
            });
            const selected = getSelectedDropdownPlaylists();
            savePartyPlaylists(selected);
            updatePartyDropdownSummary();
        });
    }

    if (partyDdPlayBtn) {
        partyDdPlayBtn.addEventListener('click', () => {
            const selected = getSelectedDropdownPlaylists();
            if (selected.length === 0) {
                alert('Selecciona al menos una lista.');
                return;
            }
            savePartyPlaylists(selected);
            closePartyDropdown();
            startPartyDjMode(selected);
        });
    }

    // Cerrar dropdown si se hace clic fuera
    document.addEventListener('click', (e) => {
        if (partyDropdownWrapper && !partyDropdownWrapper.contains(e.target)) {
            closePartyDropdown();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && partyDropdownMenu && partyDropdownMenu.style.display !== 'none') {
            closePartyDropdown();
        }
    });

    // Barajado balanceado intercalado (Round-Robin Interleaving):
    // Alterna equilibradamente entre las listas seleccionadas para que una lista con más
    // canciones no monopolice la reproducción, garantizando que el usuario escuche una de cada lista.
    function interleaveMultiPlaylistTracks(selectedLists, poolKey) {
        const queues = [];

        for (const pName of selectedLists) {
            const listTracks = (allPlaylists[pName] || []).map(t => ({ ...t, playlistName: pName }));
            if (listTracks.length > 0) {
                const subPoolKey = `${poolKey}_${normalizeText(pName)}`;
                const { unplayed } = getUnplayedPool(subPoolKey, listTracks, [pName, poolKey]);
                const shuffled = smartPrioritizedShuffle(unplayed);
                if (shuffled.length > 0) {
                    queues.push({ name: pName, tracks: shuffled });
                }
            }
        }

        if (queues.length === 0) return [];

        const mixed = [];
        const globalSeenIds = new Set();
        let hasMore = true;

        while (hasMore) {
            hasMore = false;
            // Barajar aleatoriamente el orden de turno en cada ronda para variedad
            const roundQueues = fisherYatesShuffle([...queues]);
            for (const q of roundQueues) {
                while (q.tracks.length > 0) {
                    const candidate = q.tracks.shift();
                    const tid = getTrackUniqueId(candidate);
                    if (!tid || !globalSeenIds.has(tid)) {
                        if (tid) globalSeenIds.add(tid);
                        mixed.push(candidate);
                        hasMore = true;
                        break;
                    }
                }
            }
        }

        return smartDeclusterArtists(mixed);
    }

    function startPartyDjMode(targetLists = null) {
        const valid = getValidPartyPlaylistNames();
        const selected = (Array.isArray(targetLists) && targetLists.length > 0)
            ? targetLists
            : getSavedPartyPlaylists();

        currentPartySelectedPlaylists = [...selected];

        let allTracks = [];
        for (const pName of selected) {
            const tracks = allPlaylists[pName];
            if (Array.isArray(tracks)) {
                tracks.forEach(t => allTracks.push({ ...t, playlistName: pName }));
            }
        }
        if (allTracks.length === 0) {
            showSyncNotification('⚠️ Las listas seleccionadas para Modo Fiesta están vacías o no disponibles.');
            return;
        }

        const isAll = valid.length > 0 && valid.every(v => selected.includes(v)) && selected.length >= valid.length;
        currentPartyPoolKey = isAll ? 'global_party' : ('party_mix_' + [...selected].sort().map(normalizeText).join('_'));

        let shuffled = [];
        if (selected.length > 1) {
            // Mezcla intercalada equitativa entre listas
            shuffled = interleaveMultiPlaylistTracks(selected, currentPartyPoolKey);
        } else {
            const { unplayed } = getUnplayedPool(currentPartyPoolKey, allTracks);
            shuffled = smartPrioritizedShuffle(unplayed);
        }

        playbackMode = 'party_dj';
        activePlaylistQueue = shuffled;
        currentQueueIndex = 0;

        const labelPrefix = isAll
            ? 'Modo Fiesta'
            : (selected.length === 1 ? `Fiesta (${selected[0]})` : `Fiesta (${selected.length} listas)`);

        const firstTrack = activePlaylistQueue[0];
        const sourceNotice = firstTrack.playlistName ? ` [${firstTrack.playlistName}]` : '';
        playQueueTrack(firstTrack, `${labelPrefix}${sourceNotice} (1/${activePlaylistQueue.length})`);
        maybeOpenCinemaForPublicShuffle();
    }

    if (btnSmartDj) {
        btnSmartDj.addEventListener('click', () => {
            startPartyDjMode();
        });
        btnSmartDj.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            togglePartyDropdown();
        });
    }

    // ==========================================================================
    // 🚀 Autoarranque por URL (?auto=fiesta-cine, ?auto=play&playlist=... o ?fiesta=1&cine=1)
    // ==========================================================================
    let hasAutoStarted = false;
    let lastAutoStartAt = 0;

    function resolvePlaylistName(rawName) {
        if (!rawName || typeof rawName !== 'string') return null;
        const clean = rawName.trim();
        if (!clean) return null;
        if (/^(modo\s*fiesta|fiesta|party)$/i.test(clean)) return '__PARTY__';
        const keys = Object.keys(allPlaylists || {});
        if (keys.includes(clean)) return clean;
        const normTarget = normalizeText(clean);
        for (const k of keys) {
            if (normalizeText(k) === normTarget) return k;
        }
        for (const k of keys) {
            if (normalizeText(k).includes(normTarget) || normTarget.includes(normalizeText(k))) return k;
        }
        return null;
    }

    function handleAutoStartUrl() {
        if (hasAutoStarted) return;
        try {
            const params = new URLSearchParams(window.location.search);
            const autoParam = (params.get('auto') || params.get('modo') || '').toLowerCase();
            const playlistParam = (params.get('playlist') || '').trim();
            const fiestaParam = params.get('fiesta') === '1' || params.get('fiesta') === 'true';
            const cineParam = params.get('cine') === '1' || params.get('cine') === 'true';

            const wantsFiesta = autoParam.includes('fiesta') || fiestaParam;
            const wantsPlay = autoParam === 'play' || autoParam.includes('play') || Boolean(playlistParam);
            const wantsCinema = autoParam.includes('cine') || cineParam;

            if (!wantsFiesta && !wantsCinema && !wantsPlay) return;
            hasAutoStarted = true;
            lastAutoStartAt = Date.now();

            // Limpiar los parámetros de autoarranque de la barra del navegador para evitar que llamadas posteriores a fetchPlaylists (ej. tras guardar ediciones) reinicien la reproducción
            try {
                const cleanUrl = new URL(window.location.href);
                cleanUrl.searchParams.delete('auto');
                cleanUrl.searchParams.delete('modo');
                cleanUrl.searchParams.delete('playlist');
                cleanUrl.searchParams.delete('fiesta');
                cleanUrl.searchParams.delete('cine');
                const newQuery = cleanUrl.searchParams.toString();
                window.history.replaceState({}, document.title, cleanUrl.pathname + (newQuery ? '?' + newQuery : '') + cleanUrl.hash);
            } catch(e) {}

            console.log(`🎉 [AutoStart] Detectado autoarranque: fiesta=${wantsFiesta}, play=${wantsPlay}, playlist=${playlistParam}, cine=${wantsCinema}`);

            const maybeOpenAutoCinema = () => {
                if (!wantsCinema) return;
                setTimeout(() => {
                    const trackToOpen = currentPlayingSong || (activePlaylistQueue && activePlaylistQueue.length > 0 ? activePlaylistQueue[0] : null);
                    if (trackToOpen) {
                        console.log('🎬 [AutoStart] Abriendo Modo Cine automático...');
                        openCinemaMode(trackToOpen, activePlaylistQueue);
                    }
                }, 400);
            };

            const resolvedPl = resolvePlaylistName(playlistParam);
            if (resolvedPl === '__PARTY__' || (wantsFiesta && !resolvedPl)) {
                startPartyDjMode();
                maybeOpenAutoCinema();
            } else if (resolvedPl) {
                if (typeof selectPlaylistTab === 'function') selectPlaylistTab(resolvedPl);
                startPlaylistShuffle(resolvedPl);
                maybeOpenAutoCinema();
            } else if (wantsPlay) {
                if (allPlaylists[currentTab] && allPlaylists[currentTab].length > 0) {
                    startPlaylistShuffle(currentTab);
                } else {
                    startPartyDjMode();
                }
                maybeOpenAutoCinema();
            } else if (wantsCinema) {
                const trackList = allPlaylists[currentTab] || [];
                if (trackList.length > 0) {
                    openCinemaMode(trackList[0], trackList);
                }
            }

            // Desbloqueo de seguridad de audio si el navegador pausó por política de autoplay
            const unlockAudioOnClick = () => {
                if (mainMusicAudio && mainMusicAudio.paused && currentPlayingSong) {
                    mainMusicAudio.play().then(() => {
                        remoteAutoplayBlocked = false;
                        updateMusicBarState(true);
                    }).catch(() => {});
                }
                window.removeEventListener('click', unlockAudioOnClick);
                window.removeEventListener('keydown', unlockAudioOnClick);
            };
            window.addEventListener('click', unlockAudioOnClick, { once: true });
            window.addEventListener('keydown', unlockAudioOnClick, { once: true });

        } catch (err) {
            console.error('[AutoStart] Error procesando autoarranque:', err);
        }
    }

    
    // ==========================================================================
    // 🎛️ Motor de Sincronización Fina & Anclaje de Frase (Jellyfin Style)
    // ==========================================================================
    let lyricsSyncOffset = 0.0;
    let isPinModeActive = false;

    const cinemaSyncSlider = document.getElementById('cinema-sync-slider');
    const cinemaSyncValue = document.getElementById('cinema-sync-value');
    const btnSyncSave = document.getElementById('btn-sync-save');
    const btnSyncAuto = document.getElementById('btn-sync-auto');
    const btnSyncAutoText = document.getElementById('btn-sync-auto-text');
    const btnCinemaReplaceClean = document.getElementById('btn-cinema-replace-clean');
    const btnSyncMinus = document.getElementById('btn-sync-minus');
    const btnSyncPlus = document.getElementById('btn-sync-plus');
    
    function showSyncNotification(msg) {
        const overlay = document.getElementById('cinema-overlay');
        const isCinemaOpen = overlay && overlay.style.display === 'flex';

        // Dentro del modo cine se ancla al overlay (position: absolute sobre él); fuera
        // (p.ej. al añadir una canción a la cola desde la cuadrícula normal) se ancla a la
        // ventana, si no el aviso nunca llega a insertarse en ningún sitio visible.
        const existing = document.querySelector(isCinemaOpen ? '.cinema-toast-notification' : '.app-toast-notification');
        if (existing) existing.remove();

        const toast = document.createElement('div');
        toast.className = isCinemaOpen ? 'cinema-toast-notification' : 'app-toast-notification';
        toast.innerHTML = `<i class="fa-solid fa-sparkles" style="color:var(--spotify-green);"></i> ${escapeHtml(msg)}`;

        if (isCinemaOpen) {
            overlay.appendChild(toast);
        } else {
            document.body.appendChild(toast);
        }
        setTimeout(() => { toast.remove(); }, 3500);
    }

    function updateLyricsSyncOffset(val) {
        lyricsSyncOffset = parseFloat(val);
        if (isNaN(lyricsSyncOffset)) lyricsSyncOffset = 0.0;
        
        if (cinemaSyncSlider) cinemaSyncSlider.value = lyricsSyncOffset.toFixed(1);
        if (cinemaSyncValue) {
            const prefix = lyricsSyncOffset > 0 ? '+' : '';
            cinemaSyncValue.textContent = `${prefix}${lyricsSyncOffset.toFixed(1)}s`;
        }

        // Guardar desfase permanente para esta canción usando safeStorage
        if (currentPlayingSong) {
            const key = `offset_${normalizeText(currentPlayingSong.artist)}_${normalizeText(currentPlayingSong.title)}`;
            safeStorage.setItem(key, lyricsSyncOffset.toFixed(1));
        }

        // Recalcular inmediatamente la línea activa
        currentCinemaActiveLine = -1;
    }

    if (cinemaSyncSlider) {
        cinemaSyncSlider.addEventListener('input', (e) => {
            updateLyricsSyncOffset(e.target.value);
            if (currentPlayingSong) {
                markTrackSyncManual(currentPlayingSong, true);
            }
        });
    }

    if (btnSyncMinus) {
        btnSyncMinus.addEventListener('click', () => {
            updateLyricsSyncOffset((lyricsSyncOffset - 0.1).toFixed(1));
            if (currentPlayingSong) {
                markTrackSyncManual(currentPlayingSong, true);
            }
        });
    }

    if (btnSyncPlus) {
        btnSyncPlus.addEventListener('click', () => {
            updateLyricsSyncOffset((lyricsSyncOffset + 0.1).toFixed(1));
            if (currentPlayingSong) {
                markTrackSyncManual(currentPlayingSong, true);
            }
        });
    }

    if (cinemaSyncValue) {
        cinemaSyncValue.addEventListener('click', () => {
            updateLyricsSyncOffset(0.0);
            if (currentPlayingSong) {
                markTrackSyncManual(currentPlayingSong, true);
            }
            showSyncNotification('Sincronía restablecida a 0.0s (Manual)');
        });
    }

    if (btnSyncAuto) {
        btnSyncAuto.addEventListener('click', async () => {
            const currentSong = currentPlayingSong || (cinemaCurrentTrackList ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (!currentSong) return;

            btnSyncAuto.disabled = true;
            btnSyncAuto.classList.add('loading');
            btnSyncAuto.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span id="btn-sync-auto-text">Calculando...</span>';

            showSyncNotification('🪄 Analizando audio para estimar inicio vocal...');
            try {
                await autoAlignLyricsWithAudio(currentSong, true);
            } catch(e) {
                console.warn('Error en auto-alineación:', e);
            } finally {
                btnSyncAuto.disabled = false;
                btnSyncAuto.classList.remove('loading');
                btnSyncAuto.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> <span id="btn-sync-auto-text">Auto</span>';
            }
        });
    }


    
    // Función reutilizable para renderizar las líneas del karaoke
    function renderCinemaLyricLines(keepPosition = false) {
        if (!cinemaLyrics || !cinemaParsedLyrics || cinemaParsedLyrics.length === 0) return;
        prevCinemaActiveLine = -1;
        prevCinemaNextLine = -1;
        const prevScroll = cinemaLyrics.scrollTop;
        cinemaLyrics.innerHTML = cinemaParsedLyrics.map(l => {
            const hasTrans = l.translation && typeof l.translation === 'string' && l.translation.trim().length > 0;
            const isSame = hasTrans ? (normalizeText(l.translation) === normalizeText(l.text)) : true;
            const showTrans = hasTrans && !isSame;
            return `
                <div class="cinema-lyric-line" id="cinema-lyric-${l.index}" data-sec="${l.seconds !== null ? l.seconds : ''}" data-index="${l.index}" title="Pulsar para activar y sincronizar karaoke desde esta frase">
                    <div class="cinema-lyric-orig">${escapeHtml(l.text)}</div>
                    ${showTrans ? `<div class="cinema-lyric-trans">${escapeHtml(l.translation)}</div>` : ''}
                </div>
            `;
        }).join('');
        // Solo preservar scroll si realmente estamos a mitad de tema (currentTime > 5s)
        const isMidSong = mainMusicAudio && mainMusicAudio.currentTime > 5;
        if (keepPosition && isMidSong) {
            cinemaLyrics.scrollTop = prevScroll;
        } else {
            cinemaLyrics.scrollTop = 0;
            cinemaLyrics.scrollTo({ top: 0, behavior: 'instant' });
            requestAnimationFrame(() => {
                if (cinemaLyrics && (!mainMusicAudio || mainMusicAudio.currentTime < 5)) {
                    cinemaLyrics.scrollTop = 0;
                }
            });
        }
        updateCinemaActiveLines(currentCinemaActiveLine);

        // Enlazar clicks en frases: Si no tiene marcas, las genera en tiempo real; si ya tiene, ajusta el desfase
        document.querySelectorAll('.cinema-lyric-line').forEach(lineEl => {
            lineEl.addEventListener('click', () => {
                if (!mainMusicAudio) return;
                const clickedIdx = parseInt(lineEl.getAttribute('data-index'), 10);
                const currAudioSec = mainMusicAudio.currentTime || 0;
                
                const hasExistingTimestamps = cinemaParsedLyrics.some(l => typeof l.seconds === 'number' && l.seconds > 0);

                if (!hasExistingTimestamps) {
                    // --- AUTO-GENERACIÓN Y ANCLAJE DESDE LA ESTROFA PULSADA ---
                    const totalLines = cinemaParsedLyrics.length;
                    const dur = mainMusicAudio.duration || (totalLines * 4.0);
                    const avgStep = 3.6;

                    cinemaParsedLyrics = cinemaParsedLyrics.map((l, idx) => {
                        let lineSec = 0;
                        if (idx === clickedIdx) {
                            lineSec = currAudioSec;
                        } else if (idx < clickedIdx) {
                            const diff = clickedIdx - idx;
                            lineSec = Math.max(0, parseFloat((currAudioSec - (diff * avgStep)).toFixed(2)));
                        } else {
                            const diff = idx - clickedIdx;
                            const remainingSecs = Math.max(10, dur - currAudioSec);
                            const step = remainingSecs / Math.max(1, totalLines - clickedIdx);
                            lineSec = parseFloat((currAudioSec + (diff * Math.min(avgStep, step))).toFixed(2));
                        }
                        const mins = Math.floor(lineSec / 60);
                        const secs = Math.floor(lineSec % 60);
                        return {
                            ...l,
                            seconds: lineSec,
                            time: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
                            hasTimestamp: true
                        };
                    });

                    lyricsSyncOffset = 0.0;
                    if (cinemaSyncSlider) cinemaSyncSlider.value = 0.0;
                    if (cinemaSyncValue) cinemaSyncValue.textContent = '0.0s';
                    isUserScrollingCinema = false;
                    clearTimeout(userScrollTimer);

                    renderCinemaLyricLines(true);
                    showSyncNotification(`🎙️ ¡Karaoke activado desde esta estrofa! Pulsa 💾 para guardarlo permanentemente.`);
                } else {
                    // --- SINCRONIZACIÓN FINA CON MARCAS EXISTENTES ---
                    const sec = parseFloat(lineEl.getAttribute('data-sec'));
                    if (!isNaN(sec)) {
                        const newOffset = (sec - currAudioSec);
                        updateLyricsSyncOffset(newOffset.toFixed(1));
                        isUserScrollingCinema = false;
                        clearTimeout(userScrollTimer);
                        showSyncNotification(`📍 Subtítulos sincronizados (${newOffset >= 0 ? '+' : ''}${newOffset.toFixed(1)}s). Pulsa 💾 para grabar.`);
                        if (currentPlayingSong) {
                            markTrackSyncManual(currentPlayingSong, true);
                        }
                    }
                }
            });
        });
    }

    
    if (btnCinemaReplaceClean) {
        btnCinemaReplaceClean.addEventListener('click', async () => {
            const currentSong = currentPlayingSong || (cinemaCurrentTrackList ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (!currentSong) return;

            btnCinemaReplaceClean.disabled = true;
            btnCinemaReplaceClean.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Descargando...';
            showSyncNotification('⏳ Descargando versión oficial de estudio (puede tardar hasta 1 minuto)...');

            let subsSec = null;
            if (cinemaParsedLyrics && cinemaParsedLyrics.length > 0) {
                const lastLine = cinemaParsedLyrics[cinemaParsedLyrics.length - 1];
                if (lastLine) {
                    if (typeof lastLine.seconds === 'number') subsSec = Math.round(lastLine.seconds);
                    else if (lastLine.time) {
                        const p = lastLine.time.split(':');
                        subsSec = Math.round(parseInt(p[0], 10) * 60 + parseFloat(p[1] || 0));
                    }
                }
            }

            // Duración esperada de estudio: dar prioridad absoluta a la duración asignada a la canción
            let expectedDurationSec = null;
            if (currentSong.durationMs && !isNaN(currentSong.durationMs) && currentSong.durationMs > 20000) {
                expectedDurationSec = Math.round(currentSong.durationMs / 1000);
            } else if (subsSec && subsSec > 20) {
                expectedDurationSec = subsSec;
            }

            try {
                const controller = new AbortController();
                // Timeout amplio de 120s para permitir descarga limpia sin falsos cortes en el navegador
                const timeoutId = setTimeout(() => controller.abort(), 120000);

                const res = await fetch('/api/track/replace-clean-audio', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        artist: currentSong.artist,
                        title: currentSong.rawTitle || currentSong.title,
                        category: getTrackPlaylistName(currentSong),
                        discardCurrent: true,
                        expectedDurationSec: expectedDurationSec || null,
                        audioUrl: currentSong.audioUrl || (mainMusicAudio ? mainMusicAudio.src : null)
                    })
                });
                clearTimeout(timeoutId);

                let data = null;
                try {
                    data = await res.json();
                } catch (jsonErr) {
                    throw new Error(`Respuesta inválida del servidor (HTTP ${res.status})`);
                }

                if (res.ok && data.success) {
                    const freshUrl = data.relUrl || `/media-music/${encodeURIComponent(currentSong.playlistName || currentTab || 'Siglo XXI')}/${encodeURIComponent(`${currentSong.artist} - ${currentSong.rawTitle || currentSong.title}.mp3`)}`;

                    // 1. Restablecer el desfase a 0.0s
                    const key = `offset_${normalizeText(currentSong.artist)}_${normalizeText(currentSong.title)}`;
                    safeStorage.setItem(key, '0.0');
                    lyricsSyncOffset = 0.0;
                    updateLyricsSyncOffset(0.0);

                    // 2. Actualizar referencia de la pista actual
                    currentSong.audioUrl = freshUrl;
                    if (currentSong.videoItem) currentSong.videoItem.streamUrl = freshUrl;
                    if (data.size) currentSong.sizeBytes = data.size;

                    // 3. Recargar inmediatamente el nuevo audio en el reproductor y reproducir desde el inicio (0s)
                    if (mainMusicAudio) {
                        mainMusicAudio.pause();
                        mainMusicAudio.src = `${freshUrl}?t=${Date.now()}`;
                        mainMusicAudio.currentTime = 0;
                        mainMusicAudio.load();
                        try {
                            await mainMusicAudio.play();
                            updateMusicBarState(true);
                        } catch(playErr) {
                            console.warn('Autoplay al reemplazar audio:', playErr);
                            setTimeout(() => {
                                mainMusicAudio.play().then(() => updateMusicBarState(true)).catch(() => {});
                            }, 150);
                        }
                    }

                    // 4. Si estamos en Modo Cine, recargar la pista y sincronizar las letras de inmediato
                    if (cinemaOverlay && cinemaOverlay.style.display === 'flex') {
                        renderCinemaTrack(currentSong);
                    }

                    const desc = data.versionDesc || (data.candidate && data.candidate.title) || 'Versión de estudio';
                    showSyncNotification(`✨ ¡Pista cambiada! (${desc}). Descartada la anterior.`);
                    btnCinemaReplaceClean.innerHTML = '<i class="fa-solid fa-check"></i> Reemplazada';
                    setTimeout(() => {
                        btnCinemaReplaceClean.disabled = false;
                        btnCinemaReplaceClean.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Versión';
                    }, 3000);
                } else {
                    throw new Error((data && data.error) || `Error en la descarga (HTTP ${res.status})`);
                }
            } catch(e) {
                console.error('Error reemplazando versión limpia:', e);
                const errMsg = e.name === 'AbortError' ? 'Tiempo de espera agotado buscando versión alternativa' : e.message;
                showSyncNotification('❌ ' + errMsg);
                btnCinemaReplaceClean.disabled = false;
                btnCinemaReplaceClean.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Versión';
            }
        });
    }

    
    function updateCinemaSubsDurationBadge(customText) {
        const durBadge = document.getElementById('cinema-subs-dur-text');
        if (!durBadge) return;
        if (customText) {
            durBadge.textContent = customText;
            return;
        }
        if (!cinemaParsedLyrics || cinemaParsedLyrics.length === 0) {
            durBadge.textContent = '--:--';
            return;
        }
        const lastLine = cinemaParsedLyrics[cinemaParsedLyrics.length - 1];
        let sec = 0;
        if (lastLine) {
            if (typeof lastLine.seconds === 'number') sec = lastLine.seconds;
            else if (lastLine.time) {
                const parts = lastLine.time.split(':');
                sec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
            }
        }
        if (!sec || isNaN(sec)) {
            durBadge.textContent = '--:--';
            return;
        }
        const mins = Math.floor(sec / 60);
        const secs = Math.floor(sec % 60);
        durBadge.textContent = `${mins}:${secs.toString().padStart(2, '0')}`;
    }

    const btnCinemaReplaceSubs = document.getElementById('btn-cinema-replace-subs');
    if (btnCinemaReplaceSubs) {
        btnCinemaReplaceSubs.addEventListener('click', async () => {
            const currentSong = currentPlayingSong || (cinemaCurrentTrackList ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (!currentSong) return;

            btnCinemaReplaceSubs.disabled = true;
            btnCinemaReplaceSubs.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Rotando...';
            showSyncNotification('🔍 Buscando otra versión de subtítulos en la base de datos...');

            try {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 20000);

                const res = await fetch('/api/lyrics/cycle-version', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        artist: currentSong.artist,
                        title: currentSong.rawTitle || currentSong.title
                    })
                });
                clearTimeout(timeoutId);

                let data = null;
                try {
                    data = await res.json();
                } catch (jsonErr) {
                    throw new Error(`Respuesta inválida del servidor (HTTP ${res.status})`);
                }

                if (res.ok && data.success && data.lyrics && data.lyrics.length > 0) {
                    cinemaParsedLyrics = data.lyrics.map((l, idx) => {
                        let sec = null;
                        if (typeof l.seconds === 'number') sec = l.seconds;
                        else if (l.time) {
                            const parts = l.time.split(':');
                            sec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
                        }
                        return { ...l, seconds: sec, index: idx, hasTimestamp: sec !== null };
                    });

                    // Restablecer desfase a 0.0s
                    const key = `offset_${normalizeText(currentSong.artist)}_${normalizeText(currentSong.title)}`;
                    safeStorage.setItem(key, '0.0');
                    updateLyricsSyncOffset(0.0);

                    renderCinemaLyricLines();
                    updateCinemaSubsDurationBadge();

                    // Actualizar caché de letras en memoria para mantener la versión elegida
                    const trackKey = getTrackPreloadKey(currentSong);
                    const cached = preloadedDetailsCache.get(trackKey);
                    if (cached) {
                        cached.lyrics = cinemaParsedLyrics;
                        preloadedDetailsCache.set(trackKey, cached);
                    }

                    // Auto-alinear acústicamente si no tiene marca manual previa
                    autoAlignLyricsWithAudio(currentSong, false);

                    showSyncNotification(`✨ Versión de subs ${data.candidateIndex}/${data.totalCandidates} cargada (Duración: ${data.subsDuration})`);
                } else {
                    showSyncNotification('⚠️ ' + ((data && data.error) || 'No se encontraron otras versiones de subtítulos.'));
                }
            } catch(e) {
                console.error('Error rotando versión de subtítulos:', e);
                const errMsg = e.name === 'AbortError' ? 'Tiempo de espera agotado buscando subtítulos' : (e.message || 'Error al cambiar versión de subtítulos');
                showSyncNotification('❌ ' + errMsg);
            } finally {
                btnCinemaReplaceSubs.disabled = false;
                btnCinemaReplaceSubs.innerHTML = '<i class="fa-solid fa-closed-captioning"></i> Versión Subs';
            }
        });
    }

    if (btnSyncSave) {
        btnSyncSave.addEventListener('click', () => {
            const currentSong = currentPlayingSong || (cinemaCurrentTrackList ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (!currentSong || !cinemaParsedLyrics || cinemaParsedLyrics.length === 0) return;

            // 1. Aplicación INSTANTÁNEA en memoria (0ms, feedback inmediato)
            const effOffset = lyricsSyncOffset || 0;
            cinemaParsedLyrics = cinemaParsedLyrics.map((l, idx) => {
                let currSec = 0;
                if (typeof l.seconds === 'number') currSec = l.seconds;
                else if (l.time) {
                    const parts = l.time.split(':');
                    currSec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
                }
                const newSec = Math.max(0, parseFloat((currSec - effOffset).toFixed(2)));
                const mins = Math.floor(newSec / 60);
                const secs = Math.floor(newSec % 60);
                return {
                    ...l,
                    index: idx,
                    seconds: newSec,
                    time: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
                    hasTimestamp: true
                };
            });

            // 2. Restablecer offset temporal y safeStorage a 0.0 (ya que el desfase quedó integrado en los segundos)
            const key1 = `offset_${normalizeText(currentSong.artist)}_${normalizeText(currentSong.title)}`;
            safeStorage.setItem(key1, '0.0');
            if (currentSong.rawTitle) {
                const key2 = `offset_${normalizeText(currentSong.artist)}_${normalizeText(currentSong.rawTitle)}`;
                safeStorage.setItem(key2, '0.0');
            }
            updateLyricsSyncOffset(0.0);
            renderCinemaLyricLines(true);

            // 3. Actualizar la caché de precarga del cliente para no revertir a la letra antigua al cambiar de pista o traducir
            const trackKey1 = getTrackPreloadKey(currentSong);
            const cached1 = preloadedDetailsCache.get(trackKey1);
            if (cached1) {
                cached1.lyrics = cinemaParsedLyrics;
                preloadedDetailsCache.set(trackKey1, cached1);
            }
            const trackKey2 = `${normalizeText(currentSong.artist)}__${normalizeText(currentSong.title)}`;
            const cached2 = preloadedDetailsCache.get(trackKey2);
            if (cached2) {
                cached2.lyrics = cinemaParsedLyrics;
                preloadedDetailsCache.set(trackKey2, cached2);
            }

            // 4. Icono de guardado instantáneo sin esperas
            btnSyncSave.classList.add('saved');
            btnSyncSave.innerHTML = '<i class="fa-solid fa-check"></i>';
            showSyncNotification('💾 ¡Karaoke y marcas de tiempo grabadas!');

            setTimeout(() => {
                btnSyncSave.classList.remove('saved');
                btnSyncSave.innerHTML = '<i class="fa-solid fa-floppy-disk"></i>';
            }, 1500);

            // 5. Persistencia en el servidor (enviando el array final ya calculado para evitar dobles desfases)
            fetch('/api/lyrics/save-offset', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({
                    artist: currentSong.artist,
                    title: currentSong.title,
                    rawTitle: currentSong.rawTitle,
                    lyrics: cinemaParsedLyrics
                })
            }).then(r => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.json();
            }).then(data => {
                if (data && data.success && data.lyrics) {
                    cinemaParsedLyrics = data.lyrics.map((l, idx) => ({
                        ...l,
                        index: idx,
                        hasTimestamp: true
                    }));
                    // Refrescar caché y DOM con confirmación del servidor
                    if (cached1) cached1.lyrics = cinemaParsedLyrics;
                    if (cached2) cached2.lyrics = cinemaParsedLyrics;
                    renderCinemaLyricLines(true);
                } else {
                    showSyncNotification('⚠️ Error al guardar en servidor: ' + ((data && data.error) || 'desconocido'));
                }
            }).catch(err => {
                console.error('Error guardando sincronización en servidor:', err);
                showSyncNotification('❌ No se pudo conectar con el servidor para guardar las letras');
            });
        });
    }




    function getTrackSyncKey(track) {
        if (!track) return '';
        return `${normalizeText(track.artist)}_${normalizeText(track.rawTitle || track.title)}`;
    }

    function isTrackSyncManual(track) {
        if (!track) return false;
        const key = getTrackSyncKey(track);
        return safeStorage.getItem(`manual_sync_${key}`) === 'true';
    }

    function markTrackSyncManual(track, isManual = true) {
        if (!track) return;
        const key = getTrackSyncKey(track);
        if (isManual) {
            safeStorage.setItem(`manual_sync_${key}`, 'true');
        } else {
            safeStorage.removeItem(`manual_sync_${key}`);
        }
        updateSyncAutoButtonUI(isManual);
    }

    function updateSyncAutoButtonUI(isManual) {
        if (!btnSyncAuto) return;
        if (isManual) {
            btnSyncAuto.classList.remove('active');
            btnSyncAuto.classList.add('manual');
            btnSyncAuto.innerHTML = '<i class="fa-solid fa-hand"></i> <span id="btn-sync-auto-text">Manual</span>';
            btnSyncAuto.title = 'Ajuste manual guardado para esta canción. Pulsa para volver a Auto.';
        } else {
            btnSyncAuto.classList.add('active');
            btnSyncAuto.classList.remove('manual');
            btnSyncAuto.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> <span id="btn-sync-auto-text">Auto</span>';
            btnSyncAuto.title = 'Auto-sincronización activa. Si mueves el slider o ajustas estrofas, se guardará en manual.';
        }
    }

    // Auto-alineador acústico inteligente y ultraligero (<40ms)
    let autoAligningTrackKey = null;
    async function autoAlignLyricsWithAudio(track, force = false) {
        if (!track || !cinemaParsedLyrics || cinemaParsedLyrics.length === 0) return;
        const trackKey = getTrackSyncKey(track);

        // Si ya está marcada como ajuste manual y no es forzado, respetar ajuste manual
        if (!force && isTrackSyncManual(track)) {
            updateSyncAutoButtonUI(true);
            return;
        }

        // Buscar el primer timestamp cantado en la letra
        const firstSingingLine = cinemaParsedLyrics.find(l => typeof l.seconds === 'number' && l.seconds > 1.5 && (l.text || '').trim().length > 1);
        if (!firstSingingLine || typeof firstSingingLine.seconds !== 'number') {
            updateSyncAutoButtonUI(false);
            return;
        }
        const lrcFirstSec = firstSingingLine.seconds;

        // Evitar múltiples análisis concurrentes para la misma pista
        if (autoAligningTrackKey === trackKey) return;
        autoAligningTrackKey = trackKey;

        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) return;

            // Obtener primeros ~650 KB de audio (aprox. 18-25 segundos en 320kbps) mediante Range header ultra-rápido
            const audioUrl = track.audioUrl || (mainMusicAudio ? mainMusicAudio.src : null);
            if (!audioUrl) return;

            const res = await fetch(audioUrl, {
                headers: { 'Range': 'bytes=0-655360' }
            });
            if (!res.ok && res.status !== 206) return;
            const arrayBuf = await res.arrayBuffer();

            // Decodificar offline en buffer de audio
            const tempCtx = new (window.AudioContext || window.webkitAudioContext)();
            let audioBuffer = null;
            try {
                audioBuffer = await tempCtx.decodeAudioData(arrayBuf);
            } catch(decErr) {
                // Si el chunk parcial no pudo decodificarse como stream cerrado, intentar con AudioContext existente
                tempCtx.close().catch(()=>{});
                return;
            }
            tempCtx.close().catch(()=>{});

            if (!audioBuffer) return;

            const channelData = audioBuffer.getChannelData(0);
            const sampleRate = audioBuffer.sampleRate;
            const windowSize = Math.floor(sampleRate * 0.05); // Bloques de 50ms
            const numBlocks = Math.floor(channelData.length / windowSize);

            // Calcular envolvente de energía RMS por bloque de 50ms
            const rmsProfile = [];
            let maxRms = 0;
            let ambientRms = 0;
            for (let i = 0; i < numBlocks; i++) {
                let sumSq = 0;
                const startIdx = i * windowSize;
                for (let j = 0; j < windowSize; j++) {
                    const sample = channelData[startIdx + j];
                    sumSq += sample * sample;
                }
                const rms = Math.sqrt(sumSq / windowSize);
                rmsProfile.push(rms);
                if (rms > maxRms) maxRms = rms;
                if (i < 20) ambientRms += rms; // Primer segundo como referencia ambiental
            }
            ambientRms = ambientRms / Math.min(20, rmsProfile.length);

            // Umbral de ataque vocal: aumento notable sobre el fondo instrumental/silencio
            const vocalThreshold = Math.max(0.045, ambientRms * 2.2, maxRms * 0.22);
            let detectedVocalSec = null;

            // Buscar el primer punto donde la energía vocal se sostiene durante al menos 150ms (3 bloques)
            for (let i = 4; i < numBlocks - 3; i++) {
                const bTime = (i * windowSize) / sampleRate;
                if (bTime < 1.0) continue; // Ignorar el primer segundo
                if (rmsProfile[i] >= vocalThreshold && rmsProfile[i+1] >= vocalThreshold && rmsProfile[i+2] >= vocalThreshold * 0.8) {
                    detectedVocalSec = parseFloat(bTime.toFixed(1));
                    break;
                }
            }

            if (detectedVocalSec !== null) {
                // Desfase estimado = (Letra - Audio Real)
                let calcOffset = parseFloat((firstSingingLine.seconds - detectedVocalSec).toFixed(1));

                if (calcOffset >= -15.0 && calcOffset <= 15.0) {
                    if (Math.abs(calcOffset) < 0.4) calcOffset = 0.0;

                    if (currentPlayingSong && getTrackSyncKey(currentPlayingSong) === trackKey) {
                        updateLyricsSyncOffset(calcOffset);
                        if (btnSyncAuto) btnSyncAuto.classList.add('active');
                        if (calcOffset !== 0.0) {
                            showSyncNotification(`🪄 Auto-sincronía aplicada (${calcOffset > 0 ? '+' : ''}${calcOffset.toFixed(1)}s). Pulsa 💾 para grabar.`);
                            markTrackSyncManual(currentPlayingSong, true);
                        } else {
                            showSyncNotification('ℹ️ La letra ya parece alineada con la voz (desfase < 0.4s)');
                        }
                    }
                } else if (force) {
                    showSyncNotification(`⚠️ Desfase calculado (${calcOffset.toFixed(1)}s) fuera de rango seguro (-15s a +15s). Usa el anclaje manual.`);
                }
            } else if (force) {
                showSyncNotification('ℹ️ No se detectó inicio vocal claro en los primeros compases. Usa el anclaje manual con 1 clic en la estrofa.');
            }
        } catch(e) {
            console.warn('Auto-alineador acústico:', e);
        } finally {
            if (autoAligningTrackKey === trackKey) {
                autoAligningTrackKey = null;
            }
        }
    }

    function loadTrackSyncOffset(track) {
        if (!track) return;
        const key = `offset_${normalizeText(track.artist)}_${normalizeText(track.title)}`;
        let saved = 0.0;
        const val = safeStorage.getItem(key);
        if (val !== null) saved = parseFloat(val);
        updateLyricsSyncOffset(saved);

        // Reflejar si la canción tiene preferencia manual guardada
        const isManual = isTrackSyncManual(track);
        updateSyncAutoButtonUI(isManual);
    }

    
    // ==========================================================================
        // ==========================================================================
    // 🎚️ Web Audio API: Normalización Inteligente Adaptativa (AGC + Limiter)
    // ==========================================================================
    let audioCtx = null;
    let audioSourceNode = null;
    let compressorNode = null;
    let normalizerGainNode = null;
    let analyserNode = null;
    let agcInterval = null;
    let isAudioNormalizationActive = true; // Siempre activo de forma permanente

    function initAudioNormalizationGraph() {
        if (audioCtx) return;
        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass || !mainMusicAudio) return;
            audioCtx = new AudioContextClass();

            // Configurar crossOrigin para permitir Web Audio
            mainMusicAudio.crossOrigin = "anonymous";
            audioSourceNode = audioCtx.createMediaElementSource(mainMusicAudio);

            // 1. Ganancia adaptable dinámica (AGC)
            normalizerGainNode = audioCtx.createGain();
            normalizerGainNode.gain.setValueAtTime(1.8, audioCtx.currentTime);

            // 2. Limitador/Compresor transparente de protección
            compressorNode = audioCtx.createDynamicsCompressor();
            compressorNode.threshold.setValueAtTime(-14, audioCtx.currentTime);
            compressorNode.knee.setValueAtTime(12, audioCtx.currentTime);
            compressorNode.ratio.setValueAtTime(8, audioCtx.currentTime);
            compressorNode.attack.setValueAtTime(0.003, audioCtx.currentTime);
            compressorNode.release.setValueAtTime(0.18, audioCtx.currentTime);

            // 3. Analizador de sonoridad en tiempo real
            analyserNode = audioCtx.createAnalyser();
            analyserNode.fftSize = 1024;
            analyserNode.smoothingTimeConstant = 0.8;

            updateNormalizationRoute();
            updateNormalizationButtonState();
            startAdaptiveGainControl();
        } catch(e) {
            console.log('Info Web Audio Normalizer:', e.message);
        }
    }

    function startAdaptiveGainControl() {
        if (agcInterval) clearInterval(agcInterval);
        const sampleBuffer = new Float32Array(1024);

        agcInterval = setInterval(() => {
            if (!isAudioNormalizationActive || !audioCtx || !analyserNode || !normalizerGainNode || !mainMusicAudio || mainMusicAudio.paused) {
                return;
            }

            try {
                analyserNode.getFloatTimeDomainData(sampleBuffer);
                let sumSq = 0;
                for (let i = 0; i < sampleBuffer.length; i++) {
                    sumSq += sampleBuffer[i] * sampleBuffer[i];
                }
                const rms = Math.sqrt(sumSq / sampleBuffer.length);

                // Solo actuar si hay señal musical audible (evitar amplificar silencios)
                if (rms > 0.008) {
                    const currentDb = 20 * Math.log10(rms);
                    // Nivel estándar broadcast confortable (-16 dB RMS)
                    const targetDb = -16.0;
                    const dbDiff = targetDb - currentDb;

                    let desiredGain = Math.pow(10, dbDiff / 20);
                    // Limitar ganancia en rango seguro: min 0.7x (-3 dB), max 3.2x (+10 dB)
                    desiredGain = Math.max(0.7, Math.min(3.2, desiredGain));

                    // Transición ultrasuave (0.35s) sin saltos audibles
                    normalizerGainNode.gain.setTargetAtTime(desiredGain, audioCtx.currentTime, 0.35);
                }
            } catch(err) {}
        }, 120);
    }

    function updateNormalizationRoute() {
        if (!audioSourceNode || !audioCtx) return;
        try {
            audioSourceNode.disconnect();
            if (normalizerGainNode) normalizerGainNode.disconnect();
            if (compressorNode) compressorNode.disconnect();
            if (analyserNode) analyserNode.disconnect();

            if (isAudioNormalizationActive) {
                // Cadena activa: Fuente -> Ganancia Adaptativa (AGC) -> Compresor/Limitador -> Analizador -> Salida
                audioSourceNode.connect(normalizerGainNode);
                normalizerGainNode.connect(compressorNode);
                compressorNode.connect(analyserNode);
                analyserNode.connect(audioCtx.destination);
            } else {
                // Bypass directo a salida pasando por analizador para visualización y salto de silencios
                audioSourceNode.connect(analyserNode);
                analyserNode.connect(audioCtx.destination);
            }
        } catch(e) {
            console.log('Error conectando ruta de normalización:', e.message);
        }
    }

    function updateNormalizationButtonState() {
        // La normalización inteligente está siempre activa de forma permanente
    }

    // ==========================================================================
    // 🛡️ Screen Wake Lock API: Evitar suspensión del PC durante la reproducción
    // ==========================================================================
    let wakeLockSentinel = null;

    async function requestWakeLock() {
        if ('wakeLock' in navigator) {
            try {
                if (!wakeLockSentinel) {
                    wakeLockSentinel = await navigator.wakeLock.request('screen');
                    wakeLockSentinel.addEventListener('release', () => {
                        wakeLockSentinel = null;
                    });
                    console.log('🛡️ Wake Lock activo: El PC no se suspenderá mientras suene la música.');
                }
            } catch (err) {
                console.log('Wake Lock no disponible o denegado:', err.message);
            }
        }
    }

    function releaseWakeLock() {
        if (wakeLockSentinel) {
            try {
                wakeLockSentinel.release().then(() => {
                    wakeLockSentinel = null;
                    console.log('💤 Wake Lock liberado: El PC puede suspenderse con normalidad.');
                }).catch(() => {});
            } catch (e) {
                wakeLockSentinel = null;
            }
        }
    }

    // Re-adquirir el Wake Lock automáticamente si se cambia de pestaña mientras suena
    document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible') {
            if (mainMusicAudio && !mainMusicAudio.paused) {
                await requestWakeLock();
            }
            if (artistGalleryActiveView === 'equalizer' && cinemaOverlay && cinemaOverlay.style.display === 'flex') {
                startCinemaEqualizer();
            }
        } else {
            stopCinemaEqualizer();
        }
    });

    // Audio Element Event Listeners
    if (mainMusicAudio) {
        mainMusicAudio.addEventListener('play', () => {
            requestWakeLock();
            if (!audioCtx) initAudioNormalizationGraph();
            if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(()=>{});
        });
        mainMusicAudio.addEventListener('pause', () => {
            releaseWakeLock();
        });

    // ==========================================================================
    // 🔇 DETECCIÓN INTELIGENTE DE SILENCIOS FINALES (GAPLESS SHUFFLE)
    // ==========================================================================
    let silenceConsecutiveDuration = 0;
    let lastSilenceCheckTimestamp = null;
    let isAutoSkippingSilence = false;
    const silenceSampleBuffer = new Float32Array(512);

    function checkEndOfTrackSilence() {
        if (!mainMusicAudio || mainMusicAudio.paused || mainMusicAudio.ended || isAutoSkippingSilence) {
            silenceConsecutiveDuration = 0;
            lastSilenceCheckTimestamp = null;
            return;
        }

        // 1. CONDICIÓN: Activo en reproducción continua (no saltar si está en modo repetir 1 pista)
        if (playbackMode === 'repeat_one') {
            silenceConsecutiveDuration = 0;
            lastSilenceCheckTimestamp = null;
            return;
        }

        const dur = mainMusicAudio.duration;
        const curr = mainMusicAudio.currentTime;
        if (!dur || isNaN(dur) || dur < 25) return;

        // 2. CANDADO 1: Ventana de Zona Final ampliada (hasta 35s antes del fin para canciones con colas largas o vídeos)
        const remaining = dur - curr;
        if (remaining > 35) {
            silenceConsecutiveDuration = 0;
            lastSilenceCheckTimestamp = null;
            return;
        }

        // Umbral dinámico de duración según lo cerca que esté del final:
        // - Si faltan más de 15s (ej. 25-30s como videoclips): requiere 2.2s de silencio absoluto
        // - Si faltan entre 3s y 15s: requiere 1.4s de silencio
        // - Si faltan menos de 3s: con 0.8s ya salta limpiamente
        const requiredSilenceSec = remaining > 15 ? 2.2 : (remaining > 3 ? 1.4 : 0.8);

        // 3. CANDADO 2: Medición de nivel sonoro (RMS acústico real)
        const now = performance.now();
        const deltaSec = lastSilenceCheckTimestamp ? Math.min(0.5, (now - lastSilenceCheckTimestamp) / 1000) : 0.25;
        lastSilenceCheckTimestamp = now;

        let isSilent = false;
        if (analyserNode && audioCtx && audioCtx.state === 'running') {
            try {
                analyserNode.getFloatTimeDomainData(silenceSampleBuffer);
                let sumSq = 0;
                for (let i = 0; i < silenceSampleBuffer.length; i++) {
                    sumSq += silenceSampleBuffer[i] * silenceSampleBuffer[i];
                }
                const rms = Math.sqrt(sumSq / silenceSampleBuffer.length);
                // Nivel inferior a -50.5 dB (amplitud RMS < 0.003) = silencio humano / ausencia de señal
                if (rms < 0.003) {
                    isSilent = true;
                }
            } catch(e) {
                isSilent = false;
            }
        } else {
            // Si Web Audio no está disponible, salto seguro en los últimos 1.5 segundos
            if (remaining <= 1.5) isSilent = true;
        }

        // 4. CANDADO 3: Silencio continuo sostenido
        if (isSilent) {
            silenceConsecutiveDuration += deltaSec;
            if (silenceConsecutiveDuration >= requiredSilenceSec) {
                console.log(`[Auto-Skip Silencio] Silencio final detectado (${silenceConsecutiveDuration.toFixed(1)}s en remaining ${remaining.toFixed(1)}s). Pasando limpiamente a siguiente pista...`);
                isAutoSkippingSilence = true;
                silenceConsecutiveDuration = 0;
                lastSilenceCheckTimestamp = null;

                showSyncNotification('⏭️ Silencio final omitido: siguiente canción');

                // Pausar limpiamente la pista actual antes de iniciar la siguiente para evitar colisión de decodificadores
                try { mainMusicAudio.pause(); } catch(e){}
                playNextTrack();
                setTimeout(() => { isAutoSkippingSilence = false; }, 800);
            }
        } else {
            // Si vuelve a sonar cualquier sonido, reiniciar el acumulador
            silenceConsecutiveDuration = 0;
        }
    }

        mainMusicAudio.addEventListener('timeupdate', () => {
            if (!mainMusicAudio.duration) return;
            const curr = mainMusicAudio.currentTime;
            const dur = mainMusicAudio.duration;
            if (musicTimeCurr) musicTimeCurr.textContent = formatTime(curr);
            if (musicTimeDur) musicTimeDur.textContent = formatTime(dur);
            if (musicSeekSlider && !musicSeekSlider.dragging) {
                musicSeekSlider.value = (curr / dur) * 100;
            }

            if (cinemaTimeCurr) cinemaTimeCurr.textContent = formatTime(curr);
            if (cinemaTimeDur) cinemaTimeDur.textContent = formatTime(dur);
            if (cinemaSeekSlider && !cinemaSeekSlider.dragging) {
                cinemaSeekSlider.value = (curr / dur) * 100;
            }

            // Detección de silencios finales en modo aleatorio
            checkEndOfTrackSilence();

            // Karaoke Mode: Real-time Lyric Highlight & Auto-scroll
            if (cinemaOverlay && cinemaOverlay.style.display === 'flex' && cinemaParsedLyrics.length > 0) {
                let activeIdx = -1;
                const hasTimestamps = cinemaParsedLyrics.some(l => l.hasTimestamp);
                if (hasTimestamps) {
                    const adjustedTime = curr + lyricsSyncOffset;
                    for (let i = 0; i < cinemaParsedLyrics.length; i++) {
                        if (cinemaParsedLyrics[i].seconds === null) continue;
                        if (cinemaParsedLyrics[i].seconds <= adjustedTime + 0.25) {
                            activeIdx = i;
                        }
                    }
                }

                if (activeIdx !== currentCinemaActiveLine) {
                    updateCinemaActiveLines(activeIdx);
                }
            }
        });

        mainMusicAudio.addEventListener('ended', () => {
            if (!isAutoSkippingSilence) {
                playNextTrack();
            }
        });

        mainMusicAudio.addEventListener('error', (e) => {
            console.warn('[Audio Tag Error]', mainMusicAudio.error);
            if (currentPlayingSong && currentPlayingSong.audioUrl) {
                setTimeout(() => {
                    if (mainMusicAudio.error && currentPlayingSong) {
                        console.log('[Audio Recovery] Reintentando carga tras error transitorio...');
                        mainMusicAudio.load();
                        mainMusicAudio.play().then(() => updateMusicBarState(true)).catch(() => updateMusicBarState(false));
                    }
                }, 400);
            }
        });
    }

    if (musicSeekSlider && mainMusicAudio) {
        musicSeekSlider.addEventListener('input', (e) => {
            if (mainMusicAudio.duration) {
                mainMusicAudio.currentTime = (parseFloat(e.target.value) / 100) * mainMusicAudio.duration;
            }
        });
    }

    if (cinemaSeekSlider && mainMusicAudio) {
        cinemaSeekSlider.addEventListener('input', (e) => {
            if (mainMusicAudio.duration) {
                mainMusicAudio.currentTime = (parseFloat(e.target.value) / 100) * mainMusicAudio.duration;
            }
        });
    }

    async function autoDownloadMissingTrack(track) {
        if (!track) return;
        try {
            const res = await fetch('/api/track/replace-clean-audio', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    artist: track.artist,
                    title: track.rawTitle || track.title,
                    category: getTrackPlaylistName(track)
                })
            });
            const data = await res.json();
            if (data.success && data.relUrl) {
                track.audioUrl = data.relUrl;
                if (track.videoItem) track.videoItem.streamUrl = data.relUrl;
                if (currentPlayingSong && currentPlayingSong.title === track.title) {
                    mainMusicAudio.src = `${data.relUrl}?t=${Date.now()}`;
                    mainMusicAudio.currentTime = 0;
                    mainMusicAudio.play().then(() => updateMusicBarState(true)).catch(() => {});
                    showSyncNotification(`✨ ¡Audio listo para "${track.title}"!`);
                }
                fetchPlaylists();
            } else {
                showSyncNotification(`❌ No se pudo descargar audio para "${track.title}"`);
            }
        } catch(e) {
            console.error('Error en autoDownloadMissingTrack:', e);
        }
    }

    if (musicBtnPlay && mainMusicAudio) {
        musicBtnPlay.addEventListener('click', () => {
            if (!currentPlayingSong || (!currentPlayingSong.audioUrl && (!mainMusicAudio.src || mainMusicAudio.src === '' || mainMusicAudio.src === window.location.href))) {
                if (currentPlayingSong) {
                    showSyncNotification(`⏳ Descargando versión de estudio para "${currentPlayingSong.title}"...`);
                    autoDownloadMissingTrack(currentPlayingSong);
                }
                return;
            }
            if (isCastConnected && castRemotePlayerController) {
                castRemotePlayerController.playOrPause();
                return;
            }
            if (mainMusicAudio.paused) {
                mainMusicAudio.play();
                updateMusicBarState(true);
            } else {
                mainMusicAudio.pause();
                updateMusicBarState(false);
            }
            renderSongs();
        });
    }

    if (musicBtnNext) {
        musicBtnNext.addEventListener('click', () => {
            playNextTrack();
        });
    }

    if (musicBtnPrev) {
        musicBtnPrev.addEventListener('click', () => {
            playPrevTrack();
        });
    }

    if (musicVolSlider && mainMusicAudio) {
        musicVolSlider.addEventListener('input', (e) => {
            mainMusicAudio.volume = parseFloat(e.target.value);
            if (musicBtnMute) {
                musicBtnMute.innerHTML = mainMusicAudio.volume === 0 ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
            }
        });
    }

    if (musicBtnMute && mainMusicAudio) {
        musicBtnMute.addEventListener('click', () => {
            mainMusicAudio.muted = !mainMusicAudio.muted;
            musicBtnMute.innerHTML = mainMusicAudio.muted ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
        });
    }

    if (musicBtnClose && mainMusicAudio && musicPlayerBar) {
        musicBtnClose.addEventListener('click', () => {
            mainMusicAudio.pause();
            mainMusicAudio.src = '';

            playbackMode = 'idle';
            currentPlayingSong = null;
            musicPlayerBar.style.display = 'none';
            renderSongs();
        });
    }

    if (musicBtnCinema) {
        musicBtnCinema.addEventListener('click', () => {
            if (currentPlayingSong) {
                openCinemaMode(currentPlayingSong, activePlaylistQueue);
            }
        });
    }

    // ==========================================================================
    // 🎶 Main Songs Render Function (Grid & List with 4 Buttons)
    // ==========================================================================
    function renderSongs() {
        if (currentTab === 'Radio') {
            if (btnPlaylistShuffle) btnPlaylistShuffle.style.display = 'none';
            renderRadioStations();
            return;
        }

        if (currentTab === 'Éxitos España') {
            if (btnPlaylistShuffle) btnPlaylistShuffle.style.display = 'none';
            renderRetroHitsView();
            return;
        }
        if (btnPlaylistShuffle) btnPlaylistShuffle.style.display = 'inline-flex';

        const isGlobalSearch = searchQuery.trim().length > 0;
        let tracksToFilter = [];

        if (isGlobalSearch) {
            // Búsqueda global en todas las playlists
            for (const [pName, pTracks] of Object.entries(allPlaylists)) {
                for (const t of pTracks) {
                    tracksToFilter.push({ ...t, playlistName: pName });
                }
            }
            document.querySelectorAll('.tab-button').forEach(b => b.classList.remove('active'));
        } else {
            // Filtrado local dentro de la pestaña actual
            const pTracks = allPlaylists[currentTab] || [];
            tracksToFilter = pTracks.map(t => ({ ...t, playlistName: currentTab }));
            selectPlaylistTab(currentTab);
        }

        let filtered = tracksToFilter.filter(t => {
            const matchGlobal = isGlobalSearch ? checkMatch(t, searchQuery) : true;
            const matchQuick = checkMatch(t, quickFilterQuery);
            const matchPill = matchQuickPill(t);
            return matchGlobal && matchQuick && matchPill;
        });

        filtered = sortTracks(filtered);
        currentDisplayedTracks = filtered;

        if (isGlobalSearch) {
            currentSectionTitle.innerHTML = `<i class="fa-solid fa-magnifying-glass" style="color: var(--spotify-green);"></i> Búsqueda global: "${escapeHtml(searchQuery)}"`;
            resultsCountText.textContent = `${filtered.length} canciones encontradas en el catálogo`;
            if (btnPlaylistShuffle) {
                btnPlaylistShuffle.title = `Reproducir los ${filtered.length} resultados de la búsqueda en modo aleatorio`;
            }
        } else {
            const currentIcon = playlistIcons[currentTab] || 'fa-compact-disc';
            currentSectionTitle.innerHTML = `<i class="fa-solid ${currentIcon}" style="color: var(--spotify-green);"></i> ${currentTab}`;
            resultsCountText.textContent = `${filtered.length} canciones encontradas`;
            if (btnPlaylistShuffle) {
                btnPlaylistShuffle.title = (quickFilterQuery && quickFilterQuery.trim().length > 0)
                    ? `Reproducir los ${filtered.length} resultados filtrados en modo aleatorio`
                    : `Reproducir esta lista en modo aleatorio continuo`;
            }
        }

        songsGrid.className = viewMode === 'list' ? 'songs-grid view-list-mode' : 'songs-grid';
        songsGrid.innerHTML = '';

        if (filtered.length === 0) {
            const emptyMsg = isGlobalSearch
                ? `No se encontraron canciones para "${escapeHtml(searchQuery)}" en ninguna lista.`
                : `No se encontraron canciones en la categoría "${escapeHtml(currentTab)}".`;
            songsGrid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 60px 20px; color: var(--text-muted);">
                    <i class="fa-solid fa-compact-disc" style="font-size: 3rem; margin-bottom: 16px; opacity: 0.3;"></i>
                    <p>${emptyMsg}</p>
                </div>
            `;
            return;
        }

        filtered.forEach(song => {
            const card = document.createElement('div');
            const isPlayingThisSong = currentPlayingSong && currentPlayingSong.title === song.title && currentPlayingSong.artist === song.artist && mainMusicAudio && !mainMusicAudio.paused;
            card.className = isPlayingThisSong ? 'song-card playing' : 'song-card';

            const coverHtml = song.coverUrl 
                ? `<img src="${song.coverUrl}" alt="${song.album || song.title}" class="cover-img" onerror="this.style.display='none'; this.nextElementSibling.style.display='block';">
                   <i class="fa-solid fa-record-vinyl music-icon" style="display:none;"></i>`
                : `<i class="fa-solid fa-record-vinyl music-icon"></i>`;

            const briefDate = formatBriefDate(song.releaseDate, song.releaseYear);
            const playlistIcon = playlistIcons[song.playlistName] || 'fa-compact-disc';
            const playlistBadgeHtml = isGlobalSearch ? `
                <div style="margin-top: 4px; margin-bottom: 6px;">
                    <span class="track-playlist-badge" data-switch-tab="${escapeHtml(song.playlistName)}" title="Ir a la lista ${escapeHtml(song.playlistName)}">
                        <i class="fa-solid ${playlistIcon}"></i> ${escapeHtml(song.playlistName)}
                    </span>
                </div>
            ` : '';

            if (viewMode === 'grid') {
                card.innerHTML = `
                    <div class="card-cover">
                        ${coverHtml}
                        <div class="play-overlay">
                            <div class="play-button-icon" style="${isPlayingThisSong ? 'background:#ef4444; color:#fff;' : ''}">
                                <i class="fa-solid ${isPlayingThisSong ? 'fa-pause' : 'fa-play'}"></i>
                            </div>
                        </div>
                    </div>
                    <div class="song-info">
                        ${playlistBadgeHtml}
                        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 4px;">
                            <div style="flex: 1; min-width: 0;">
                                <div class="song-title" title="${escapeHtml(song.title)}">${escapeHtml(song.title)}</div>
                                <div class="song-artist" title="${escapeHtml(song.artist)}">${escapeHtml(song.artist)}</div>
                            </div>
                            <div class="meta-pills-col">
                                <span class="badge-pill badge-duration" title="Duración">
                                    <i class="fa-regular fa-clock"></i> ${song.durationFmt || '03:30'}
                                </span>
                                <span class="badge-pill badge-date" title="Fecha de lanzamiento: ${escapeHtml(song.releaseDate || song.releaseYear || '')}">
                                    <i class="fa-regular fa-calendar"></i> ${briefDate}
                                </span>
                            </div>
                        </div>
                        <div class="song-album-name" title="Álbum: ${escapeHtml(song.album || 'Desconocido')}">${escapeHtml(song.album || 'Álbum Desconocido')}</div>
                        <div class="card-action-icons">
                            <button class="btn-card-action btn-act-credits" title="Ver Créditos y Detalles" data-action="credits">
                                <i class="fa-solid fa-circle-info"></i>
                            </button>
                            <button class="btn-card-action btn-act-lyrics" title="Ver Letra Sincronizada" data-action="lyrics">
                                <i class="fa-solid fa-microphone"></i>
                            </button>
                            <button class="btn-card-action btn-act-analysis" title="Ver Análisis Sónico Modular" data-action="analysis">
                                <i class="fa-solid fa-microscope"></i>
                            </button>
                            <button class="btn-card-action btn-act-play ${isPlayingThisSong ? 'playing' : ''}" title="${isPlayingThisSong ? 'Pausar canción' : 'Reproducir canción'}" data-action="play">
                                <i class="fa-solid ${isPlayingThisSong ? 'fa-pause' : 'fa-play'}"></i>
                            </button>
                        </div>
                    </div>
                `;
            } else {
                // Lista detallada
                card.innerHTML = `
                    <div class="card-cover">
                        ${coverHtml}
                    </div>
                    <div class="card-body">
                        <div class="song-info-primary">
                            <div class="song-title" style="font-size: 1rem;" title="${escapeHtml(song.title)}">${escapeHtml(song.title)}</div>
                            <div class="song-artist" title="${escapeHtml(song.artist)}">${escapeHtml(song.artist)}</div>
                            ${isGlobalSearch ? `<span class="track-playlist-badge" data-switch-tab="${escapeHtml(song.playlistName)}" style="margin-top: 4px;" title="Ir a la lista ${escapeHtml(song.playlistName)}"><i class="fa-solid ${playlistIcon}"></i> ${escapeHtml(song.playlistName)}</span>` : ''}
                        </div>
                        <div class="song-album-info" title="${escapeHtml(song.album || 'Álbum')}">
                            <i class="fa-solid fa-compact-disc"></i> ${escapeHtml(song.album || 'Álbum Desconocido')}
                        </div>
                        <div class="song-year-info">
                            <span class="badge-pill badge-date"><i class="fa-regular fa-calendar"></i> ${briefDate}</span>
                        </div>
                        <div class="song-year-info" style="width: 85px;">
                            <span class="badge-pill badge-duration"><i class="fa-regular fa-clock"></i> ${song.durationFmt || '03:30'}</span>
                        </div>
                        <div class="card-action-icons" style="margin-top: 0; padding-top: 0; display: grid; grid-template-columns: repeat(4, 38px); width: auto; gap: 6px;">
                            <button class="btn-card-action btn-act-credits" title="Ver Créditos" data-action="credits">
                                <i class="fa-solid fa-circle-info"></i>
                            </button>
                            <button class="btn-card-action btn-act-lyrics" title="Ver Letra" data-action="lyrics">
                                <i class="fa-solid fa-microphone"></i>
                            </button>
                            <button class="btn-card-action btn-act-analysis" title="Ver Análisis Sónico" data-action="analysis">
                                <i class="fa-solid fa-microscope"></i>
                            </button>
                            <button class="btn-card-action btn-act-play ${isPlayingThisSong ? 'playing' : ''}" title="${isPlayingThisSong ? 'Pausar' : 'Reproducir'}" data-action="play">
                                <i class="fa-solid ${isPlayingThisSong ? 'fa-pause' : 'fa-play'}"></i>
                            </button>
                        </div>
                    </div>
                `;
            }

            card.addEventListener('click', (e) => {
                const badgeBtn = e.target.closest('.track-playlist-badge');
                if (badgeBtn) {
                    e.stopPropagation();
                    const targetPlaylist = badgeBtn.getAttribute('data-switch-tab');
                    if (targetPlaylist) {
                        searchQuery = '';
                        searchInput.value = '';
                        selectPlaylistTab(targetPlaylist);
                        renderSongs();
                    }
                    return;
                }

                const actionBtn = e.target.closest('.btn-card-action');
                if (actionBtn) {
                    e.stopPropagation();
                    const action = actionBtn.getAttribute('data-action');
                    if (action === 'play') {
                        handleCardPlayClick(song);
                    } else if (action === 'analysis') {
                        openSongModal(song, 'tab-microscope');
                    } else if (action === 'lyrics') {
                        openSongModal(song, 'tab-lyrics');
                    } else if (action === 'credits') {
                        openSongModal(song, 'tab-credits');
                    } else {
                        openSongModal(song, 'tab-credits');
                    }
                    return;
                }

                // If clicking cover play overlay
                const playOverlay = e.target.closest('.play-overlay');
                if (playOverlay) {
                    e.stopPropagation();
                    handleCardPlayClick(song);
                    return;
                }

                // Si estamos en búsqueda global y pulsamos la tarjeta, cambiamos a esa lista y abrimos el modal
                if (isGlobalSearch && song.playlistName) {
                    searchQuery = '';
                    searchInput.value = '';
                    selectPlaylistTab(song.playlistName);
                    renderSongs();
                }
                openSongModal(song, 'tab-credits');
            });
            songsGrid.appendChild(card);
        });
    }

    // Eventos de Pestañas (Ventana Lateral)
    document.querySelectorAll('.tab-button').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab-button').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentTab = btn.getAttribute('data-tab'); 
            activeQuickPill = 'all'; 
            quickFilterQuery = ''; 
            if(quickFilterInput) quickFilterInput.value = ''; 
            updateSidebarActiveBadge(currentTab);
            closeSidebar();
            renderQuickPills();
            renderSongs();
        });
    });

    // Búsqueda en vivo
    searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value;
        renderSongs();
    });

    if (quickFilterInput) {
        quickFilterInput.addEventListener('input', (e) => {
            quickFilterQuery = e.target.value;
            renderSongs();
        });
    }

    // Controles de Ordenamiento
    function updateSortDirButtonAppearance() {
        if (!sortDirIcon || !btnSortDir) return;
        if (sortBy === 'random') {
            sortDirIcon.className = 'fa-solid fa-shuffle';
            btnSortDir.title = 'Volver a barajar';
        } else {
            sortDirIcon.className = sortAsc ? 'fa-solid fa-arrow-down-a-z' : 'fa-solid fa-arrow-up-z-a';
            btnSortDir.title = sortAsc ? 'Orden Ascendente (A-Z / Antiguo)' : 'Orden Descendente (Z-A / Reciente)';
        }
    }
    updateSortDirButtonAppearance();

    sortSelect.addEventListener('change', (e) => {
        sortBy = e.target.value;
        if (sortBy === 'random') reshuffleRandomSort();
        updateSortDirButtonAppearance();
        renderSongs();
    });

    btnSortDir.addEventListener('click', () => {
        // En modo Aleatorio no hay ascendente/descendente que valga: el botón sirve para
        // barajar de nuevo en su lugar.
        if (sortBy === 'random') {
            reshuffleRandomSort();
            renderSongs();
            return;
        }
        sortAsc = !sortAsc;
        updateSortDirButtonAppearance();
        renderSongs();
    });

    // Controles de Vista (Cuadrícula / Lista)
    btnViewGrid.addEventListener('click', () => {
        viewMode = 'grid';
        btnViewGrid.classList.add('active');
        btnViewList.classList.remove('active');
        renderSongs();
    });

    btnViewList.addEventListener('click', () => {
        viewMode = 'list';
        btnViewList.classList.add('active');
        btnViewGrid.classList.remove('active');
        renderSongs();
    });

    // Eventos Modal - Cambios de pestaña interna del modal
    document.querySelectorAll('.modal-nav-tab').forEach(tabBtn => {
        tabBtn.addEventListener('click', () => {
            const targetId = tabBtn.getAttribute('data-modal-tab');
            if (typeof switchModalTab === 'function') {
                switchModalTab(targetId);
            } else {
                document.querySelectorAll('.modal-nav-tab').forEach(b => b.classList.remove('active'));
                document.querySelectorAll('.modal-tab-content').forEach(c => c.classList.remove('active'));
                tabBtn.classList.add('active');
                const targetContent = document.getElementById(targetId);
                if (targetContent) {
                    targetContent.classList.add('active');
                    targetContent.scrollTop = 0;
                }
            }
        });
    });

    // Abrir Modal con detalle de canción
    function openSongModal(song, initialTab = 'tab-credits') {
        currentModalSong = song;
        document.getElementById('modal-title-text').textContent = cleanDisplayTitle(song.title, song.artist);
        document.getElementById('modal-artist-text').textContent = song.artist;

        switchModalTab(initialTab);

        const modalBody = document.querySelector('.modal-body') || document.querySelector('.song-modal-content');
        if (modalBody) {
            modalBody.scrollTop = 0;
            if (typeof modalBody.scrollTo === 'function') {
                modalBody.scrollTo({ top: 0, behavior: 'instant' });
            }
        }

        // Mostrar de inmediato los créditos con los datos que ya tenemos del catálogo, y
        // limpiar letra/análisis a un estado neutro para no dejar ver por un instante (o si
        // falla el fetch) los de la canción abierta anteriormente en este mismo modal.
        populateCreditsTab({}, song);
        populateLyricsTab(null);
        populateAnalysisTab(null, song.artist, song.title);

        songModal.classList.add('active');

        const trackTitleQuery = song.rawTitle || song.title;
        fetch(`/api/track/detail?artist=${encodeURIComponent(song.artist)}&title=${encodeURIComponent(trackTitleQuery)}`)
            .then(res => res.json())
            .then(detail => {
                // Si el usuario cerró este modal y abrió el de otra canción mientras la
                // petición estaba en vuelo, descartar esta respuesta desactualizada.
                if (currentModalSong !== song) return;

                // Sincronizar inmediatamente los metadatos verificados hacia el objeto canción y la interfaz activa
                if (detail && (detail.geminiEnriched || detail.album)) {
                    if (detail.album && detail.album !== song.album) {
                        song.album = detail.album;
                    }
                    if (detail.releaseYear) song.releaseYear = detail.releaseYear;
                    if (detail.releaseDate) song.releaseDate = detail.releaseDate;
                    if (detail.coverUrl) song.coverUrl = detail.coverUrl;

                    const isCurrent = currentPlayingSong && (
                        currentPlayingSong === song ||
                        (currentPlayingSong.title === song.title && currentPlayingSong.artist === song.artist)
                    );

                    if (isCurrent) {
                        currentPlayingSong.album = song.album;
                        currentPlayingSong.releaseYear = song.releaseYear;
                        currentPlayingSong.releaseDate = song.releaseDate;
                        if (song.coverUrl) currentPlayingSong.coverUrl = song.coverUrl;

                        const cinAlb = document.getElementById('cinema-album');
                        if (cinAlb && song.album) {
                            cinAlb.textContent = `${song.album} • ${formatBriefDate(song.releaseDate, song.releaseYear)}`;
                        }
                        if (song.coverUrl) {
                            const cinCov = document.getElementById('cinema-cover');
                            const cinBg = document.getElementById('cinema-bg');
                            const musCov = document.getElementById('music-bar-cover');
                            if (cinCov) cinCov.src = song.coverUrl;
                            if (cinBg) cinBg.style.backgroundImage = `url('${song.coverUrl}')`;
                            if (musCov) musCov.src = song.coverUrl;
                        }
                    }
                }

                populateCreditsTab(detail, song);
                populateLyricsTab(detail);
                populateAnalysisTab(detail, song.artist, song.title);
            })
            .catch(err => {
                console.error('Error cargando detalle adicional:', err);
                if (currentModalSong !== song) return;
                populateLyricsTab(null);
                populateAnalysisTab(null, song.artist, song.title);
            });
    }

    function populateCreditsTab(detail, song) {
        detail = detail || {};
        song = song || {};
        const cleanCredit = (val, fb) => (!val || val === 'null' || val === 'N/A' || val === 'undefined') ? fb : val;
        const artist = cleanCredit(detail.composers, cleanCredit(detail.artist, cleanCredit(song.artist, 'Artista Principal')));
        const album = cleanCredit(detail.album, cleanCredit(song.album, 'Álbum Oficial'));
        const year = cleanCredit(detail.releaseYear, cleanCredit(detail.year, cleanCredit(song.releaseYear, 'Año Desconocido')));
        const duration = cleanCredit(song.durationFmt, cleanCredit(detail.durationFmt, '03:30'));
        const label = cleanCredit(detail.label, 'Sello Discográfico Principal');
        const genre = cleanCredit(detail.genre, 'Pop / Rock / Dance');
        const isVerified = detail.geminiEnriched === true;

        document.getElementById('tab-credits').innerHTML = `
            <div class="credits-grid" style="margin-top: 10px;">
                <div class="credit-card">
                    <i class="fa-solid fa-user-pen"></i>
                    <div class="credit-label">Compositor / Autor</div>
                    <div class="credit-value">${escapeHtml(artist)}</div>
                </div>
                <div class="credit-card">
                    <i class="fa-solid fa-compact-disc"></i>
                    <div class="credit-label">Álbum</div>
                    <div class="credit-value" style="display:flex; flex-direction:column; gap:4px;">
                        <span>${escapeHtml(album)}</span>
                        ${isVerified ? '<span style="font-size:0.7rem; color:var(--spotify-green,#1db954); font-weight:700;"><i class="fa-solid fa-shield-check"></i> Álbum Original (Gemini IA)</span>' : ''}
                    </div>
                </div>
                <div class="credit-card">
                    <i class="fa-solid fa-calendar-day"></i>
                    <div class="credit-label">Año de Lanzamiento</div>
                    <div class="credit-value">${escapeHtml(year)}</div>
                </div>
                <div class="credit-card">
                    <i class="fa-solid fa-clock"></i>
                    <div class="credit-label">Duración</div>
                    <div class="credit-value">${escapeHtml(duration)}</div>
                </div>
                <div class="credit-card">
                    <i class="fa-solid fa-building"></i>
                    <div class="credit-label">Sello Discográfico</div>
                    <div class="credit-value">${escapeHtml(label)}</div>
                </div>
                <div class="credit-card">
                    <i class="fa-solid fa-music"></i>
                    <div class="credit-label">Género Musical</div>
                    <div class="credit-value">${escapeHtml(genre)}</div>
                </div>
            </div>
            <div style="margin-top: 18px; display: flex; justify-content: flex-end; align-items: center; gap: 12px; flex-wrap: wrap;">
                <button class="btn-gemini-enrich" id="btn-enrich-credits-gemini" title="Consultar a Gemini IA para obtener el álbum original de estudio (descartando Grandes Éxitos), compositores reales y sello">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> ${isVerified ? 'Re-verificar con Gemini IA' : 'Identificar Álbum Original con Gemini IA'}
                </button>
            </div>
        `;

        const btnEnrich = document.getElementById('btn-enrich-credits-gemini');
        if (btnEnrich) {
            btnEnrich.onclick = async () => {
                const targetSong = song || currentModalSong || currentPlayingSong;
                if (!targetSong) return;
                btnEnrich.disabled = true;
                btnEnrich.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Consultando discografía original con Gemini...';
                try {
                    const trackTitleQuery = targetSong.rawTitle || targetSong.title;
                    const res = await fetch('/api/metadata/enrich-gemini', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            artist: targetSong.artist,
                            title: trackTitleQuery
                        })
                    });
                    const data = await res.json();
                    if (data.success && data.metadata) {
                        const meta = data.metadata;
                        targetSong.album = meta.album;
                        targetSong.releaseYear = meta.releaseYear;
                        targetSong.releaseDate = meta.releaseDate;
                        targetSong.composers = meta.composers;
                        targetSong.label = meta.label;
                        targetSong.genre = meta.genre;

                        if (meta.coverUrl) {
                            targetSong.coverUrl = meta.coverUrl;
                        }

                        // Sincronizar también currentPlayingSong si es la misma canción
                        const isCurrentPlaying = currentPlayingSong && (
                            currentPlayingSong === targetSong ||
                            (currentPlayingSong.title === targetSong.title && currentPlayingSong.artist === targetSong.artist)
                        );
                        if (isCurrentPlaying) {
                            currentPlayingSong.album = meta.album;
                            currentPlayingSong.releaseYear = meta.releaseYear;
                            currentPlayingSong.releaseDate = meta.releaseDate;
                            currentPlayingSong.composers = meta.composers;
                            currentPlayingSong.label = meta.label;
                            currentPlayingSong.genre = meta.genre;
                            if (meta.coverUrl) currentPlayingSong.coverUrl = meta.coverUrl;
                        }

                        const cinCov = document.getElementById('cinema-cover');
                        const cinBg = document.getElementById('cinema-bg');
                        const musCov = document.getElementById('music-bar-cover');
                        if (meta.coverUrl) {
                            if (cinCov) cinCov.src = meta.coverUrl;
                            if (cinBg) cinBg.style.backgroundImage = `url('${meta.coverUrl}')`;
                            if (musCov) musCov.src = meta.coverUrl;
                        }

                        const cinAlb = document.getElementById('cinema-album');
                        if (cinAlb && meta.album) {
                            cinAlb.textContent = `${meta.album} • ${formatBriefDate(meta.releaseDate, meta.releaseYear)}`;
                        }

                        populateCreditsTab(meta, targetSong);
                        renderSongs();
                        showSyncNotification(`✨ Álbum original identificado: "${meta.album}" (${meta.releaseYear})`);
                    } else {
                        showSyncNotification('⚠️ ' + (data.error || 'No se pudo obtener información de Gemini'));
                        btnEnrich.disabled = false;
                        btnEnrich.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Identificar Álbum Original con Gemini IA';
                    }
                } catch(e) {
                    showSyncNotification('❌ Error de conexión al consultar Gemini');
                    btnEnrich.disabled = false;
                    btnEnrich.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Identificar Álbum Original con Gemini IA';
                }
            };
        }
    }

    function populateLyricsTab(detail) {
        const lyricsContainer = document.getElementById('lyrics-content-list');
        lyricsContainer.innerHTML = '';

        if (detail && detail.isInstrumental) {
            lyricsContainer.innerHTML = `
                <div style="text-align: center; padding: 50px 20px; color: var(--text-muted); display: flex; flex-direction: column; align-items: center; gap: 14px;">
                    <div style="width: 80px; height: 80px; border-radius: 50%; border: 2px dashed rgba(255,255,255,0.2); display: flex; align-items: center; justify-content: center; background: radial-gradient(circle, rgba(99,102,241,0.2) 0%, rgba(0,0,0,0) 70%);">
                        <i class="fa-solid fa-compact-disc fa-spin" style="font-size: 2.6rem; color: var(--primary, #6366f1); opacity: 0.9; --fa-animation-duration: 9s;"></i>
                    </div>
                    <div>
                        <h4 style="color: #fff; font-size: 1.2rem; margin: 0 0 6px 0;">Pista Instrumental</h4>
                        <p style="font-size: 0.9rem; margin: 0; opacity: 0.7;">Esta canción es instrumental y no contiene letra vocal registrada.</p>
                    </div>
                </div>
            `;
            return;
        }

        if (!detail || !detail.lyrics || detail.lyrics.length === 0) {
            lyricsContainer.innerHTML = `
                <div style="text-align: center; padding: 40px; color: var(--text-muted);">
                    <i class="fa-solid fa-microphone-slash" style="font-size: 2.5rem; margin-bottom: 12px; opacity: 0.4;"></i>
                    <p>No se encontró letra sincronizada para esta canción.</p>
                </div>
            `;
            return;
        }

        const btnToggle = document.createElement('button');
        btnToggle.className = 'btn-toggle-translation';
        btnToggle.innerHTML = '<i class="fa-solid fa-language"></i> Ocultar Traducción';
        btnToggle.addEventListener('click', () => {
            lyricsContainer.classList.toggle('hide-translation');
            const isHidden = lyricsContainer.classList.contains('hide-translation');
            btnToggle.innerHTML = isHidden 
                ? '<i class="fa-solid fa-language"></i> Ver Traducción' 
                : '<i class="fa-solid fa-language"></i> Ocultar Traducción';
        });
        lyricsContainer.appendChild(btnToggle);

        detail.lyrics.forEach(line => {
            const row = document.createElement('div');
            row.className = 'lyrics-row';

            const origRow = document.createElement('div');
            origRow.className = 'lyrics-row-orig';

            if (line.time) {
                const ts = document.createElement('span');
                ts.className = 'lyrics-timestamp';
                ts.textContent = line.time;
                origRow.appendChild(ts);
            }

            const textSpan = document.createElement('span');
            textSpan.className = 'lyrics-orig-text';
            textSpan.textContent = line.text;
            origRow.appendChild(textSpan);

            row.appendChild(origRow);

            const isSpanishList = currentModalSong && (currentModalSong.playlistName === 'Española' || currentModalSong.playlistName === 'Música latina' || currentTab === 'Española' || currentTab === 'Música latina');
            const isSame = line.translation ? (normalizeText(line.translation) === normalizeText(line.text)) : true;
            const showTrans = !isSpanishList && line.translation && !isSame && line.translation.trim().length > 0;

            if (showTrans) {
                const transRow = document.createElement('div');
                transRow.className = 'lyrics-row-trans';
                transRow.textContent = line.translation;
                row.appendChild(transRow);
            }

            lyricsContainer.appendChild(row);
        });
    }

    function populateAnalysisTab(detail, trackArtist, trackTitle, targetContainer = null) {
        const container = targetContainer || document.getElementById('tab-microscope');
        const artist = trackArtist || (currentModalTrack ? currentModalTrack.artist : '') || (detail && detail.analysis ? detail.analysis.artist : '');
        const title = trackTitle || (currentModalTrack ? currentModalTrack.title : '') || (detail && detail.analysis ? detail.analysis.title : '');

        if (!detail || !detail.analysis) {
            container.innerHTML = `
                <div style="text-align: center; padding: 50px 20px; color: var(--text-muted);">
                    <i class="fa-solid fa-microscope" style="font-size: 2.8rem; margin-bottom: 16px; opacity: 0.4; color: #38bdf8;"></i>
                    <h4 style="color: #fff; margin-bottom: 8px; font-size: 1.1rem;">Sin análisis sónico registrado</h4>
                    <p style="margin-bottom: 20px; font-size: 0.9rem;">¿Deseas que Gemini AI analice esta pista en profundidad ahora mismo?</p>
                    <button class="btn-reanalyze-ai" id="btn-trigger-ai-analysis">
                        <i class="fa-solid fa-wand-magic-sparkles"></i> Analizar con Gemini AI
                    </button>
                </div>
            `;
            const btn = document.getElementById('btn-trigger-ai-analysis');
            if (btn) {
                btn.addEventListener('click', () => triggerReanalysis(artist, title));
            }
            return;
        }

        const a = detail.analysis;
        const isGeneric = (a.synopsis && a.synopsis.includes("es una pieza fundamental dentro de su género")) || 
                          (a.sections && a.sections[0] && a.sections[0].points && a.sections[0].points[0] && a.sections[0].points[0].name === "El punto de inflexión creativo");

        let html = `
            <div class="analysis-container">
                <!-- Hero Card -->
                <div class="analysis-hero-card">
                    <div class="analysis-hero-top">
                        <div class="analysis-badges-row">
                            <span class="analysis-ai-badge">
                                <i class="fa-solid fa-brain"></i> ${isGeneric ? 'Plantilla Básica' : 'Gemini AI Sónico'}
                            </span>
                            ${a.year && a.year !== '2000' ? `<span class="analysis-meta-pill"><i class="fa-regular fa-calendar"></i> ${escapeHtml(a.year)}</span>` : ''}
                            ${a.album && a.album !== 'Álbum' && a.album !== 'Álbum Principal' ? `<span class="analysis-meta-pill"><i class="fa-solid fa-compact-disc"></i> ${escapeHtml(a.album)}</span>` : ''}
                        </div>
                        <button class="btn-reanalyze-ai" id="btn-reanalyze-ai" title="Regenerar análisis sónico con Gemini AI">
                            <i class="fa-solid fa-wand-magic-sparkles"></i> ${isGeneric ? 'Mejorar con Gemini IA' : 'Re-analizar con IA'}
                        </button>
                    </div>
                    <p class="analysis-synopsis-text">${escapeHtml(a.synopsis) || 'Análisis no disponible'}</p>
                </div>

                <!-- Secciones Modulares -->
                <div class="analysis-sections-grid">
        `;

        if (a.sections && a.sections.length > 0) {
            a.sections.forEach((sec, idx) => {
                let secType = 'origen';
                const lowerTitle = (sec.title || '').toLowerCase();
                if (idx === 1 || lowerTitle.includes('anatomía') || lowerTitle.includes('musical') || lowerTitle.includes('producción')) secType = 'anatomia';
                else if (idx === 2 || lowerTitle.includes('lírica') || lowerTitle.includes('mensaje') || lowerTitle.includes('letra')) secType = 'lirica';
                else if (idx === 3 || lowerTitle.includes('impacto') || lowerTitle.includes('legado') || lowerTitle.includes('cultura')) secType = 'legado';

                let pointsHtml = '';
                if (sec.points && sec.points.length > 0) {
                    pointsHtml = `
                        <div class="analysis-points-container">
                            ${sec.points.map(p => `
                                <div class="analysis-point-card">
                                    <div class="analysis-point-name">
                                        <i class="fa-solid fa-circle-dot"></i> ${escapeHtml(p.name) || 'Detalle'}
                                    </div>
                                    <p class="analysis-point-desc">${escapeHtml(p.desc)}</p>
                                </div>
                            `).join('')}
                        </div>
                    `;
                }

                html += `
                    <div class="analysis-section-card" data-type="${secType}">
                        <div class="analysis-sec-header">
                            <div class="analysis-sec-icon-wrap">
                                <i class="fa-solid ${sec.icon || 'fa-compact-disc'}"></i>
                            </div>
                            <h4 class="analysis-sec-title-text">${escapeHtml(sec.title)}</h4>
                        </div>
                        ${sec.text ? `<p class="analysis-sec-intro-text">${escapeHtml(sec.text)}</p>` : ''}
                        ${pointsHtml}
                    </div>
                `;
            });
        }

        html += `
                </div>
            </div>
        `;

        container.innerHTML = html;

        // Resetear scroll a la parte superior de forma instantánea al cargar un análisis
        const resetAnalysisScroll = () => {
            try {
                container.scrollTop = 0;
                if (typeof container.scrollTo === 'function') {
                    container.scrollTo({ top: 0, behavior: 'instant' });
                }
                const cinemaContainer = document.getElementById('cinema-analysis-container');
                if (cinemaContainer && (container === cinemaContainer || cinemaContainer.contains(container))) {
                    cinemaContainer.scrollTop = 0;
                    if (typeof cinemaContainer.scrollTo === 'function') {
                        cinemaContainer.scrollTo({ top: 0, behavior: 'instant' });
                    }
                }
                const modalBody = document.querySelector('.modal-body') || document.querySelector('.song-modal-content');
                if (modalBody && (container.id === 'tab-microscope' || (container && container.closest && container.closest('.modal-body')))) {
                    modalBody.scrollTop = 0;
                    if (typeof modalBody.scrollTo === 'function') {
                        modalBody.scrollTo({ top: 0, behavior: 'instant' });
                    }
                }
            } catch(e) {}
        };
        resetAnalysisScroll();
        requestAnimationFrame(resetAnalysisScroll);

        const reanalyzeBtn = document.getElementById('btn-reanalyze-ai');
        if (reanalyzeBtn) {
            reanalyzeBtn.addEventListener('click', () => triggerReanalysis(artist, title));
        }
    }

    async function triggerReanalysis(artist, title) {
        const btn = document.getElementById('btn-reanalyze-ai') || document.getElementById('btn-trigger-ai-analysis');
        if (btn) {
            btn.classList.add('loading');
            btn.innerHTML = `<i class="fa-solid fa-spinner"></i> Analizando con Gemini AI...`;
        }

        try {
            const res = await fetch('/api/analysis/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ artist, title, force: true })
            });

            if (res.ok) {
                const data = await res.json();
                if (data.analysis) {
                    populateAnalysisTab({ analysis: data.analysis }, artist, title);
                    return;
                }
            }
            alert('No se pudo regenerar el análisis.');
        } catch(e) {
            alert('Error de conexión al generar el análisis con IA.');
        } finally {
            if (btn) {
                btn.classList.remove('loading');
                btn.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles"></i> Re-analizar con IA`;
            }
        }
    }

    if (btnCloseModal) {
        btnCloseModal.addEventListener('click', () => {
            songModal.classList.remove('active');
        });
    }

    if (songModal) {
        songModal.addEventListener('click', (e) => {
            if (e.target === songModal) {
                songModal.classList.remove('active');
            }
        });
    }

    if (btnModalCinema) {
        btnModalCinema.addEventListener('click', () => {
            if (currentModalSong) {
                if (songModal) songModal.classList.remove('active');
                openCinemaMode(currentModalSong, [currentModalSong]);
            }
        });
    }

    // ==========================================================================
    // ==========================================================================
    // 📊 Estadísticas del Catálogo Musical & 🕒 Historial Diario
    // ==========================================================================
    let currentStatsTab = 'catalog';
    let cachedDailyHistoryPayload = null;
    let selectedHistoryDate = null;
    let historySearchFilter = '';
    let historyOnlyRepeats = false;

    function formatSpanishDayLabel(isoDate, todayIso) {
        if (!isoDate) return '';
        if (isoDate === todayIso) return 'Hoy';
        try {
            const [y, m, d] = isoDate.split('-').map(Number);
            const [ty, tm, td] = (todayIso || '').split('-').map(Number);
            const dt = new Date(y, m - 1, d);
            const tdt = new Date(ty, tm - 1, td);
            const diffDays = Math.round((tdt - dt) / 86400000);
            if (diffDays === 1) return 'Ayer';
            return dt.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'short' });
        } catch(e) {
            return isoDate;
        }
    }

    function renderCatalogStatsTab() {
        if (!statsContent) return;

        let totalTracks = 0;
        let totalDurationMs = 0;
        let totalWithLyrics = 0;
        let totalWithAnalysis = 0;
        const artistCounts = {};
        const decadeCounts = { '60s & 70s': 0, '80s': 0, '90s': 0, '2000s': 0, '2010s+': 0 };

        for (const [pName, tracks] of Object.entries(allPlaylists)) {
            tracks.forEach(t => {
                totalTracks++;
                totalDurationMs += (t.durationMs || 210000);
                if (t.hasLyrics) totalWithLyrics++;
                if (t.hasAnalysis) totalWithAnalysis++;

                const art = (t.artist || 'Desconocido').split(',')[0].split(' feat')[0].trim();
                artistCounts[art] = (artistCounts[art] || 0) + 1;

                let yr = null;
                if (t.releaseYear) yr = parseInt(t.releaseYear, 10);
                else if (t.releaseDate) yr = parseInt(t.releaseDate.split('-')[0], 10);

                if (yr) {
                    if (yr < 1980) decadeCounts['60s & 70s']++;
                    else if (yr < 1990) decadeCounts['80s']++;
                    else if (yr < 2000) decadeCounts['90s']++;
                    else if (yr < 2010) decadeCounts['2000s']++;
                    else decadeCounts['2010s+']++;
                }
            });
        }

        const totalHours = Math.round(totalDurationMs / (1000 * 60 * 60));
        const sortedArtists = Object.entries(artistCounts).sort((a, b) => b[1] - a[1]).slice(0, 8);
        const maxArtistCount = sortedArtists.length > 0 ? sortedArtists[0][1] : 1;
        const maxDecadeCount = Math.max(...Object.values(decadeCounts), 1);

        statsContent.innerHTML = `
            <div class="stats-grid-cards">
                <div class="stat-metric-card">
                    <div class="stat-metric-number">${totalTracks}</div>
                    <div class="stat-metric-label">Canciones Indexadas</div>
                </div>
                <div class="stat-metric-card">
                    <div class="stat-metric-number">${totalHours} h</div>
                    <div class="stat-metric-label">Música Ininterrumpida</div>
                </div>
                <div class="stat-metric-card">
                    <div class="stat-metric-number">${totalWithLyrics}</div>
                    <div class="stat-metric-label">Con Letras & Traducción</div>
                </div>
                <div class="stat-metric-card">
                    <div class="stat-metric-number">${totalWithAnalysis}</div>
                    <div class="stat-metric-label">Con Análisis Sónico</div>
                </div>
            </div>

            <div class="stats-charts-row">
                <div class="stats-panel-box">
                    <div class="stats-panel-title"><i class="fa-solid fa-calendar-days" style="color:var(--spotify-green);"></i> Distribución por Décadas</div>
                    ${Object.entries(decadeCounts).map(([dec, count]) => `
                        <div class="stats-bar-item">
                            <div class="stats-bar-header">
                                <span>${dec}</span>
                                <span style="color:var(--spotify-green);">${count} temas (${totalTracks ? Math.round((count/totalTracks)*100) : 0}%)</span>
                            </div>
                            <div class="stats-bar-track">
                                <div class="stats-bar-fill" style="width: ${Math.round((count/maxDecadeCount)*100)}%;"></div>
                            </div>
                        </div>
                    `).join('')}
                </div>

                <div class="stats-panel-box">
                    <div class="stats-panel-title"><i class="fa-solid fa-star" style="color:#f59e0b;"></i> Artistas con Más Canciones</div>
                    ${sortedArtists.map(([art, count]) => `
                        <div class="stats-bar-item">
                            <div class="stats-bar-header">
                                <span style="max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(art)}</span>
                                <span style="color:#38bdf8;">${count} canciones</span>
                            </div>
                            <div class="stats-bar-track">
                                <div class="stats-bar-fill" style="width: ${Math.round((count/maxArtistCount)*100)}%; background: linear-gradient(90deg, #38bdf8, #818cf8);"></div>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
    }

    function updateTodayHistoryBadge(payload) {
        const badge = document.getElementById('stats-history-today-badge');
        if (!badge || !payload) return;
        const todaySummary = (payload.days || []).find(d => d.date === payload.today);
        const count = todaySummary ? todaySummary.totalPlays : 0;
        if (count > 0) {
            badge.textContent = count;
            badge.style.display = 'inline-block';
        } else {
            badge.style.display = 'none';
        }
    }

    function findTrackInAllPlaylists(artist, title) {
        const normA = normalizeText(artist);
        const normT = normalizeText(title);
        for (const [pName, tracks] of Object.entries(allPlaylists || {})) {
            for (const t of tracks) {
                if (normalizeText(t.artist) === normA && normalizeText(t.title) === normT) {
                    return { ...t, playlistName: pName };
                }
            }
        }
        return null;
    }

    function renderDailyHistoryTab() {
        if (!statsContent) return;
        const data = cachedDailyHistoryPayload;
        if (!data) {
            statsContent.innerHTML = `<div style="text-align:center; padding:40px; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Cargando historial diario...</div>`;
            return;
        }

        const days = data.days || [];
        if (days.length === 0) {
            statsContent.innerHTML = `
                <div style="text-align:center; padding:50px 20px; color:var(--text-muted);">
                    <i class="fa-solid fa-clock-rotate-left" style="font-size:2.6rem; opacity:0.35; margin-bottom:12px;"></i>
                    <p style="font-size:1rem; color:#e2e8f0; font-weight:600; margin:0 0 6px 0;">Todavía no hay reproducciones registradas</p>
                    <p style="font-size:0.86rem; margin:0;">En cuanto escuches canciones, aquí aparecerá el registro exacto de cada día con hora y control de repetidos.</p>
                </div>
            `;
            return;
        }

        if (!selectedHistoryDate || !days.some(d => d.date === selectedHistoryDate)) {
            selectedHistoryDate = days[0].date;
        }

        const activeDaySummary = days.find(d => d.date === selectedHistoryDate) || days[0];
        const rawEntries = (data.entriesByDay && data.entriesByDay[activeDaySummary.date]) || [];
        const q = normalizeText(historySearchFilter);

        const filteredEntries = rawEntries.filter(it => {
            if (historyOnlyRepeats && (it.dayCount || 1) <= 1) return false;
            if (!q) return true;
            return normalizeText(it.artist).includes(q) || normalizeText(it.title).includes(q) || normalizeText(it.playlist).includes(q);
        });

        const quickDays = days.slice(0, 3);
        const repeatsColor = activeDaySummary.repeatCount > 0 ? '#fbbf24' : '#4ade80';
        const repeatsText = activeDaySummary.repeatCount > 0
            ? `${activeDaySummary.repeatCount} repetida${activeDaySummary.repeatCount === 1 ? '' : 's'}`
            : '0 repetidas ✓';

        statsContent.innerHTML = `
            <div class="daily-history-toolbar">
                <div class="daily-day-controls">
                    ${quickDays.map(d => `
                        <button type="button" class="daily-day-chip ${d.date === activeDaySummary.date ? 'active' : ''}" data-history-date="${d.date}">
                            ${escapeHtml(formatSpanishDayLabel(d.date, data.today))} (${d.totalPlays})
                        </button>
                    `).join('')}
                    ${days.length > 1 ? `
                        <select id="daily-history-date-select" class="daily-day-select" title="Elegir otro día">
                            ${days.map(d => `
                                <option value="${d.date}" ${d.date === activeDaySummary.date ? 'selected' : ''}>
                                    ${d.date} — ${d.totalPlays} temas${d.repeatCount > 0 ? ` (${d.repeatCount} rep.)` : ''}
                                </option>
                            `).join('')}
                        </select>
                    ` : ''}
                    ${activeDaySummary.repeatCount > 0 ? `
                        <button type="button" class="daily-day-chip ${historyOnlyRepeats ? 'active' : ''}" id="btn-history-only-repeats" title="Mostrar solo canciones repetidas ese día">
                            <i class="fa-solid fa-repeat"></i> Solo repetidas
                        </button>
                    ` : ''}
                </div>
                <input type="text" id="daily-history-search" class="daily-search-input" placeholder="Filtrar artista, título o lista..." value="${escapeHtml(historySearchFilter)}">
            </div>

            <div class="daily-summary-row">
                <div class="daily-summary-card">
                    <span class="daily-summary-num">${activeDaySummary.totalPlays}</span>
                    <span class="daily-summary-lbl">Reproducciones (${escapeHtml(formatSpanishDayLabel(activeDaySummary.date, data.today))})</span>
                </div>
                <div class="daily-summary-card">
                    <span class="daily-summary-num" style="color:#38bdf8;">${activeDaySummary.uniqueTracks}</span>
                    <span class="daily-summary-lbl">Canciones distintas</span>
                </div>
                <div class="daily-summary-card">
                    <span class="daily-summary-num" style="color:${repeatsColor};">${repeatsText}</span>
                    <span class="daily-summary-lbl">Control de repetición diaria</span>
                </div>
            </div>

            <div class="daily-history-list" id="daily-history-list">
                ${filteredEntries.length === 0 ? `
                    <div style="text-align:center; padding:30px; color:var(--text-muted); font-size:0.88rem;">
                        No hay canciones que coincidan con el filtro en este día.
                    </div>
                ` : filteredEntries.map((it, idx) => `
                    <div class="daily-history-row ${(it.dayCount || 1) > 1 ? 'is-repeat' : ''}">
                        <span class="daily-history-time">${escapeHtml(it.time || '--:--')}</span>
                        ${it.coverUrl
                            ? `<img src="${escapeHtml(it.coverUrl)}" alt="" class="daily-history-cover" onerror="this.style.visibility='hidden'">`
                            : `<div class="daily-history-cover" style="display:flex;align-items:center;justify-content:center;color:#64748b;"><i class="fa-solid fa-music"></i></div>`
                        }
                        <div class="daily-history-info">
                            <div class="daily-history-title">${escapeHtml(it.title || '')}</div>
                            <div class="daily-history-meta">
                                <span>${escapeHtml(it.artist || '')}</span>
                                <span class="daily-playlist-pill">${escapeHtml(it.playlist || 'Biblioteca')}</span>
                            </div>
                        </div>
                        ${(it.dayCount || 1) > 1 ? `<span class="daily-repeat-badge" title="Sonó ${it.dayCount} veces este día">×${it.dayCount}</span>` : ''}
                        <button type="button" class="daily-play-btn" data-hist-play-idx="${idx}" title="Reproducir esta canción">
                            <i class="fa-solid fa-play"></i>
                        </button>
                    </div>
                `).join('')}
            </div>
        `;

        // Eventos del historial diario
        statsContent.querySelectorAll('[data-history-date]').forEach(btn => {
            btn.addEventListener('click', () => {
                selectedHistoryDate = btn.getAttribute('data-history-date');
                historyOnlyRepeats = false;
                renderDailyHistoryTab();
            });
        });

        const dateSelect = document.getElementById('daily-history-date-select');
        if (dateSelect) {
            dateSelect.addEventListener('change', () => {
                selectedHistoryDate = dateSelect.value;
                historyOnlyRepeats = false;
                renderDailyHistoryTab();
            });
        }

        const btnRepeats = document.getElementById('btn-history-only-repeats');
        if (btnRepeats) {
            btnRepeats.addEventListener('click', () => {
                historyOnlyRepeats = !historyOnlyRepeats;
                renderDailyHistoryTab();
            });
        }

        const searchInp = document.getElementById('daily-history-search');
        if (searchInp) {
            searchInp.addEventListener('input', () => {
                const pos = searchInp.selectionStart;
                historySearchFilter = searchInp.value;
                renderDailyHistoryTab();
                const freshInp = document.getElementById('daily-history-search');
                if (freshInp) {
                    freshInp.focus();
                    try { freshInp.setSelectionRange(pos, pos); } catch(e) {}
                }
            });
        }

        statsContent.querySelectorAll('[data-hist-play-idx]').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = parseInt(btn.getAttribute('data-hist-play-idx'), 10);
                const item = filteredEntries[idx];
                if (!item) return;
                const found = findTrackInAllPlaylists(item.artist, item.title);
                if (found) {
                    handleCardPlayClick(found);
                    if (statsModal) {
                        statsModal.classList.remove('active');
                        setTimeout(() => { if (!statsModal.classList.contains('active')) statsModal.style.display = 'none'; }, 200);
                    }
                } else {
                    showSyncNotification(`⚠️ No se encontró "${item.title}" en las listas cargadas`);
                }
            });
        });
    }

    async function loadDailyHistoryData(andRenderIfActive = false) {
        try {
            const res = await fetch('/api/history/daily', { cache: 'no-store' });
            if (res.ok) {
                cachedDailyHistoryPayload = await res.json();
                updateTodayHistoryBadge(cachedDailyHistoryPayload);
                if (andRenderIfActive && currentStatsTab === 'history') {
                    renderDailyHistoryTab();
                }
            }
        } catch(e) {
            console.error('Error cargando historial diario:', e);
        }
    }

    function setStatsTab(tabName) {
        currentStatsTab = tabName;
        document.querySelectorAll('.stats-tab-btn').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-stats-tab') === tabName);
        });
        if (tabName === 'history') {
            renderDailyHistoryTab();
            loadDailyHistoryData(true);
        } else {
            renderCatalogStatsTab();
        }
    }

    document.querySelectorAll('.stats-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            setStatsTab(btn.getAttribute('data-stats-tab') || 'catalog');
        });
    });

    function openStatsModal() {
        if (!statsModal || !statsContent) return;

        setStatsTab(currentStatsTab);
        loadDailyHistoryData(currentStatsTab === 'history');

        statsModal.style.display = 'flex';
        // Forzar reflow antes de añadir la clase active para la animación de entrada
        setTimeout(() => {
            statsModal.classList.add('active');
        }, 10);
    }

    if (btnOpenStats) {
        btnOpenStats.addEventListener('click', openStatsModal);
    }
    if (btnCloseStats) {
        btnCloseStats.addEventListener('click', () => {
            if (statsModal) {
                statsModal.classList.remove('active');
                setTimeout(() => {
                    if (!statsModal.classList.contains('active')) statsModal.style.display = 'none';
                }, 250);
            }
        });
    }
    if (statsModal) {
        statsModal.addEventListener('click', (e) => {
            if (e.target === statsModal) {
                statsModal.classList.remove('active');
                setTimeout(() => {
                    if (!statsModal.classList.contains('active')) statsModal.style.display = 'none';
                }, 250);
            }
        });
    }

    // ==========================================================================
    // 📺 Modo Cine / Pantalla Completa
    // ==========================================================================
    
    // ==========================================================================
    // 🔬 VISTA DE ANÁLISIS MUSICAL EN MODO CINE (ALTERNATIVA A SUBTÍTULOS)
    // ==========================================================================
    let isCinemaAnalysisOpen = false;

    function toggleCinemaAnalysis(forceState = null) {
        isCinemaAnalysisOpen = (forceState !== null) ? forceState : !isCinemaAnalysisOpen;
        const btnAnalysis = document.getElementById('btn-cinema-analysis');
        const container = document.getElementById('cinema-analysis-container');
        const topToolbars = document.getElementById('cinema-top-toolbars-panel');
        const lyrics = document.getElementById('cinema-lyrics');

        if (isCinemaAnalysisOpen) {
            if (btnAnalysis) btnAnalysis.classList.add('active');
            if (container) {
                container.style.display = 'flex';
                container.scrollTop = 0;
                if (typeof container.scrollTo === 'function') {
                    container.scrollTo({ top: 0, behavior: 'instant' });
                }
            }
            if (topToolbars) topToolbars.style.display = 'none';
            if (lyrics) lyrics.style.display = 'none';

            const currTrack = currentPlayingSong || (cinemaCurrentTrackList ? cinemaCurrentTrackList[cinemaCurrentIndex] : null);
            if (currTrack) {
                loadCinemaAnalysis(currTrack);
            }
        } else {
            if (btnAnalysis) btnAnalysis.classList.remove('active');
            if (container) container.style.display = 'none';
            const isTv = cinemaOverlay && cinemaOverlay.classList.contains('tv-mode');
            if (topToolbars) topToolbars.style.display = isTv ? 'none' : 'flex';
            if (lyrics) {
                lyrics.style.display = 'block';
                const activeEl = document.querySelector('.cinema-lyric-line.active');
                if (activeEl) scrollCinemaActiveLyric(activeEl, true);
            }
        }
    }

    function loadCinemaAnalysis(track) {
        const container = document.getElementById('cinema-analysis-container');
        const bodyEl = document.getElementById('cinema-analysis-body');
        if (!bodyEl || !track) return;

        if (container) {
            container.scrollTop = 0;
            if (typeof container.scrollTo === 'function') container.scrollTo({ top: 0, behavior: 'instant' });
        }
        bodyEl.scrollTop = 0;
        if (typeof bodyEl.scrollTo === 'function') bodyEl.scrollTo({ top: 0, behavior: 'instant' });

        bodyEl.innerHTML = `
            <div style="text-align: center; padding: 50px 20px; color: var(--text-muted);">
                <i class="fa-solid fa-spinner fa-spin" style="font-size: 2.2rem; margin-bottom: 14px; color: #f59e0b;"></i>
                <p style="font-size: 0.95rem;">Cargando análisis sónico de "${track.title}"...</p>
            </div>
        `;

        const key = getTrackPreloadKey(track);
        const cachedDetail = preloadedDetailsCache.get(key);

        const applyData = (d) => {
            if (container) {
                container.scrollTop = 0;
                if (typeof container.scrollTo === 'function') container.scrollTo({ top: 0, behavior: 'instant' });
            }
            bodyEl.scrollTop = 0;
            if (typeof bodyEl.scrollTo === 'function') bodyEl.scrollTo({ top: 0, behavior: 'instant' });

            if (!d || !d.analysis) {
                bodyEl.innerHTML = `
                    <div style="text-align: center; padding: 40px 20px; color: var(--text-muted); background: rgba(15, 23, 42, 0.5); border-radius: 16px; border: 1px solid rgba(255, 255, 255, 0.08);">
                        <i class="fa-solid fa-microscope" style="font-size: 2.8rem; margin-bottom: 16px; opacity: 0.4; color: #f59e0b;"></i>
                        <h4 style="color: #fff; margin-bottom: 8px; font-size: 1.15rem;">Sin análisis sónico registrado</h4>
                        <p style="margin-bottom: 20px; font-size: 0.92rem;">¿Deseas que Gemini AI analice esta pista en profundidad ahora mismo?</p>
                        <button class="btn-reanalyze-ai" id="btn-cinema-trigger-ai" style="padding: 10px 20px; font-size: 0.95rem;">
                            <i class="fa-solid fa-wand-magic-sparkles"></i> Analizar con Gemini AI
                        </button>
                    </div>
                `;
                const triggerBtn = document.getElementById('btn-cinema-trigger-ai');
                if (triggerBtn) {
                    triggerBtn.addEventListener('click', async () => {
                        triggerBtn.disabled = true;
                        triggerBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Analizando con Gemini AI...';
                        await triggerReanalysis(track.artist, track.title);
                        const freshKey = getTrackPreloadKey(track);
                        const freshDetail = preloadedDetailsCache.get(freshKey);
                        if (freshDetail) applyData(freshDetail);
                    });
                }
                return;
            }
            populateAnalysisTab(d, track.artist, track.title, bodyEl);
            requestAnimationFrame(() => {
                if (container) {
                    container.scrollTop = 0;
                    if (typeof container.scrollTo === 'function') container.scrollTo({ top: 0, behavior: 'instant' });
                }
                bodyEl.scrollTop = 0;
                if (typeof bodyEl.scrollTo === 'function') bodyEl.scrollTo({ top: 0, behavior: 'instant' });
            });
        };

        if (cachedDetail && cachedDetail.analysis) {
            applyData(cachedDetail);
        } else {
            const trackTitleQuery = track.rawTitle || track.title;
            fetch(`/api/track/detail?artist=${encodeURIComponent(track.artist)}&title=${encodeURIComponent(trackTitleQuery)}`)
                .then(r => r.json())
                .then(d => {
                    if (d) preloadedDetailsCache.set(key, d);
                    applyData(d);
                })
                .catch(() => {
                    bodyEl.innerHTML = `
                        <div style="text-align: center; padding: 40px; color: var(--text-muted);">
                            <i class="fa-solid fa-triangle-exclamation" style="font-size: 2rem; color: #ef4444; margin-bottom: 12px;"></i>
                            <p>No se pudo cargar el análisis sónico para esta pista.</p>
                        </div>
                    `;
                });
        }
    }

    function openCinemaMode(track, trackList = null) {
        if (!cinemaOverlay) return;
        
        if (trackList && trackList.length > 0) {
            cinemaCurrentTrackList = trackList;
            cinemaCurrentIndex = cinemaCurrentTrackList.findIndex(t => t.title === track.title && t.artist === track.artist);
            if (cinemaCurrentIndex === -1) cinemaCurrentIndex = 0;
        } else {
            const list = allPlaylists[currentTab] || [];
            cinemaCurrentTrackList = list.length > 0 ? list : [track];
            cinemaCurrentIndex = cinemaCurrentTrackList.findIndex(t => t.title === track.title && t.artist === track.artist);
            if (cinemaCurrentIndex === -1) cinemaCurrentIndex = 0;
        }

        const currentTargetTrack = cinemaCurrentTrackList[cinemaCurrentIndex];
        const isAlreadyPlayingThisTrack = currentPlayingSong && 
            currentPlayingSong.title === currentTargetTrack.title && 
            currentPlayingSong.artist === currentTargetTrack.artist && 
            mainMusicAudio && !mainMusicAudio.paused;

        renderCinemaTrack(currentTargetTrack);
        if (!isAlreadyPlayingThisTrack) {
            playQueueTrack(currentTargetTrack);
        }
        document.body.style.overflow = 'hidden';
        document.documentElement.style.overflow = 'hidden';
        cinemaOverlay.style.display = 'flex';
        if (cinemaLyrics) {
            cinemaLyrics.scrollTop = 0;
            cinemaLyrics.scrollTo({ top: 0, behavior: 'instant' });
        }
        requestWakeLock();

        // Activar Pantalla Completa Nativa de Hardware (Oculta navegador, pestañas y barra de tareas)
        try {
            if (!document.fullscreenElement) {
                if (document.documentElement.requestFullscreen) {
                    document.documentElement.requestFullscreen().catch(() => {});
                } else if (document.documentElement.webkitRequestFullscreen) {
                    document.documentElement.webkitRequestFullscreen();
                } else if (document.documentElement.msRequestFullscreen) {
                    document.documentElement.msRequestFullscreen();
                }
            }
        } catch(e) {}
    }

    function closeCinemaMode() {
        if (cinemaOverlay) cinemaOverlay.style.display = 'none';
        stopArtistGallery();
        stopCinemaEqualizer();
        toggleCinemaAnalysis(false);
        if (mainMusicAudio && mainMusicAudio.paused) releaseWakeLock();
        // Si la reproducción aleatoria pública ocultó la barra flotante al abrir el modo
        // cine, restaurarla al cerrar (la música puede seguir sonando).
        if (musicPlayerBar && mainMusicAudio && !mainMusicAudio.paused) {
            musicPlayerBar.style.display = 'block';
        }
        document.body.style.overflow = '';
        document.documentElement.style.overflow = '';
        


        try {
            if (document.fullscreenElement) {
                if (document.exitFullscreen) {
                    document.exitFullscreen().catch(() => {});
                } else if (document.webkitExitFullscreen) {
                    document.webkitExitFullscreen();
                } else if (document.msExitFullscreen) {
                    document.msExitFullscreen();
                }
            }
        } catch(e) {}
    }

    
    // ==========================================================================
    // 🎨 GALERÍA DINÁMICA DE ARTISTAS CON EFECTO KEN BURNS (MODO HÍBRIDO TV)
    // ==========================================================================
    let artistGalleryInterval = null;
    let currentArtistGalleryItems = [];
    let currentArtistGalleryIndex = 0;
    let currentGallerySlideActive = 1;
    const isMobileClientBrowser = () => {
        return /android|iphone|ipad|ipod|mobile|blackberry|iemobile|opera mini/i.test(navigator.userAgent) ||
               (window.innerWidth <= 768 && ('ontouchstart' in window || navigator.maxTouchPoints > 0));
    };
    let artistGalleryActiveView = safeStorage.getItem('cinema_active_view') || (isMobileClientBrowser() ? 'equalizer' : 'gallery');
    let lastLoadedGalleryArtist = '';

    function setCinemaActiveView(viewMode, saveToStorage = false) {
        if (saveToStorage) {
            artistGalleryActiveView = viewMode;
            safeStorage.setItem('cinema_active_view', viewMode);
        } else {
            artistGalleryActiveView = viewMode;
        }

        const galleryEl = document.getElementById('cinema-artist-gallery');
        const vinylWrapEl = document.getElementById('cinema-vinyl-wrap');
        const eqWrapEl = document.getElementById('cinema-equalizer-wrap');
        const btnSwitchGallery = document.getElementById('btn-switch-gallery');
        const btnSwitchVinyl = document.getElementById('btn-switch-vinyl');
        const btnSwitchEqualizer = document.getElementById('btn-switch-equalizer');

        if (viewMode === 'equalizer') {
            if (galleryEl) galleryEl.style.display = 'none';
            if (vinylWrapEl) vinylWrapEl.style.display = 'none';
            if (eqWrapEl) eqWrapEl.style.display = 'flex';
            if (btnSwitchGallery) btnSwitchGallery.classList.remove('active');
            if (btnSwitchVinyl) btnSwitchVinyl.classList.remove('active');
            if (btnSwitchEqualizer) btnSwitchEqualizer.classList.add('active');
            startCinemaEqualizer();
        } else if (viewMode === 'vinyl') {
            stopCinemaEqualizer();
            if (galleryEl) galleryEl.style.display = 'none';
            if (eqWrapEl) eqWrapEl.style.display = 'none';
            if (vinylWrapEl) vinylWrapEl.style.display = 'flex';
            if (btnSwitchGallery) btnSwitchGallery.classList.remove('active');
            if (btnSwitchVinyl) btnSwitchVinyl.classList.add('active');
            if (btnSwitchEqualizer) btnSwitchEqualizer.classList.remove('active');
        } else {
            // Modo galería de fotos
            stopCinemaEqualizer();
            if (eqWrapEl) eqWrapEl.style.display = 'none';
            if (btnSwitchEqualizer) btnSwitchEqualizer.classList.remove('active');
            if (currentArtistGalleryItems && currentArtistGalleryItems.length > 0) {
                if (galleryEl) galleryEl.style.display = 'block';
                if (vinylWrapEl) vinylWrapEl.style.display = 'none';
                if (btnSwitchGallery) btnSwitchGallery.classList.add('active');
                if (btnSwitchVinyl) btnSwitchVinyl.classList.remove('active');
            } else {
                // Si aún no hay fotos cargadas o disponibles, mostrar vinilo temporalmente
                if (galleryEl) galleryEl.style.display = 'none';
                if (vinylWrapEl) vinylWrapEl.style.display = 'flex';
                if (btnSwitchGallery) btnSwitchGallery.classList.remove('active');
                if (btnSwitchVinyl) btnSwitchVinyl.classList.add('active');
            }
        }
    }

    function switchGallerySlide(galleryItem) {
        const slide1 = document.getElementById('artist-slide-1');
        const slide2 = document.getElementById('artist-slide-2');
        const badgeName = document.getElementById('artist-gallery-name');
        if (!slide1 || !slide2 || !galleryItem) return;

        const nextSlide = currentGallerySlideActive === 1 ? slide2 : slide1;
        const currSlide = currentGallerySlideActive === 1 ? slide1 : slide2;
        const imageUrl = typeof galleryItem === 'string' ? galleryItem : galleryItem.url;
        const artistName = typeof galleryItem === 'object' && galleryItem.artist ? galleryItem.artist : lastLoadedGalleryArtist;

        const preloadImg = new Image();
        preloadImg.onload = () => {
            nextSlide.style.backgroundImage = `url('${imageUrl}')`;
            nextSlide.classList.add('active');
            currSlide.classList.remove('active');
            currentGallerySlideActive = currentGallerySlideActive === 1 ? 2 : 1;
            // Actualizar badge con el artista específico que aparece en la foto
            if (badgeName && artistName) {
                badgeName.textContent = artistName;
            }
        };
        preloadImg.onerror = () => {
            rotateArtistGallerySlide();
        };
        preloadImg.src = imageUrl;
    }

    function rotateArtistGallerySlide() {
        if (!currentArtistGalleryItems || currentArtistGalleryItems.length <= 1) return;
        currentArtistGalleryIndex = (currentArtistGalleryIndex + 1) % currentArtistGalleryItems.length;
        const nextItem = currentArtistGalleryItems[currentArtistGalleryIndex];
        switchGallerySlide(nextItem);
    }

    function stopArtistGallery() {
        if (artistGalleryInterval) {
            clearInterval(artistGalleryInterval);
            artistGalleryInterval = null;
        }
    }

    async function loadArtistGallery(artist, coverUrl) {
        if (!artist) return;

        const isMobile = isMobileClientBrowser();
        // En móviles, la vista base predeterminada es el ecualizador para no gastar datos en fotos
        if (isMobile && artistGalleryActiveView === 'equalizer') {
            stopArtistGallery();
            setCinemaActiveView('equalizer', false);
            return;
        }
        if (isMobile && artistGalleryActiveView === 'vinyl') {
            stopArtistGallery();
            setCinemaActiveView('vinyl', false);
            return;
        }

        const badgeName = document.getElementById('artist-gallery-name');
        if (badgeName) badgeName.textContent = artist;

        // Si es el mismo artista y ya tenemos fotos cargadas, reactivar rotación si hace falta
        if (lastLoadedGalleryArtist === artist && currentArtistGalleryItems.length > 0) {
            if (!artistGalleryInterval && currentArtistGalleryItems.length > 1) {
                artistGalleryInterval = setInterval(rotateArtistGallerySlide, 12000);
            }
            const activeView = (artistGalleryActiveView === 'vinyl') ? 'vinyl' : ((artistGalleryActiveView === 'equalizer') ? 'equalizer' : 'gallery');
            setCinemaActiveView(activeView, false);
            return;
        }

        lastLoadedGalleryArtist = artist;
        stopArtistGallery();
        currentArtistGalleryItems = [];
        currentArtistGalleryIndex = 0;

        const slide1 = document.getElementById('artist-slide-1');
        const slide2 = document.getElementById('artist-slide-2');

        // Mostrar de inmediato la carátula actual en el marco para que no haya esperas
        if (coverUrl && slide1) {
            slide1.style.backgroundImage = `url('${coverUrl}')`;
            slide1.classList.add('active');
            if (slide2) slide2.classList.remove('active');
            currentGallerySlideActive = 1;
            const initView = (artistGalleryActiveView === 'vinyl') ? 'vinyl' : ((artistGalleryActiveView === 'equalizer') ? 'equalizer' : 'gallery');
            setCinemaActiveView(initView, false);
        }

        try {
            const res = await fetch(`/api/artist/images?artist=${encodeURIComponent(artist)}`);
            const data = await res.json();
            // Si el usuario ya saltó a otra pista/artista mientras esta petición estaba en
            // vuelo, descartar esta respuesta desactualizada para no pisar la galería nueva.
            if (lastLoadedGalleryArtist !== artist) return;
            if (data && data.items && Array.isArray(data.items) && data.items.length > 0) {
                currentArtistGalleryItems = data.items;
            } else if (data && data.images && Array.isArray(data.images) && data.images.length > 0) {
                currentArtistGalleryItems = data.images.map(img => ({ url: img, artist }));
            }
        } catch (err) {
            console.warn('No se pudieron obtener imágenes del artista:', err);
        }

        if (lastLoadedGalleryArtist !== artist) return;

        // Añadir la carátula al repertorio si existe y no está repetida
        if (coverUrl) {
            const hasCover = currentArtistGalleryItems.some(it => (typeof it === 'string' ? it : it.url) === coverUrl);
            if (!hasCover) {
                currentArtistGalleryItems.push({ url: coverUrl, artist });
            }
        }

        if (currentArtistGalleryItems.length > 0) {
            const firstItem = currentArtistGalleryItems[0];
            const firstUrl = typeof firstItem === 'string' ? firstItem : firstItem.url;
            const firstArtist = typeof firstItem === 'object' && firstItem.artist ? firstItem.artist : artist;

            if (slide1) {
                slide1.style.backgroundImage = `url('${firstUrl}')`;
                slide1.classList.add('active');
            }
            if (slide2) {
                slide2.classList.remove('active');
            }
            if (badgeName) badgeName.textContent = firstArtist;
            currentGallerySlideActive = 1;

            if (currentArtistGalleryItems.length > 1) {
                artistGalleryInterval = setInterval(rotateArtistGallerySlide, 12000);
            }

            // Preferir siempre la vista seleccionada por el usuario
            const activeView = (artistGalleryActiveView === 'vinyl') ? 'vinyl' : ((artistGalleryActiveView === 'equalizer') ? 'equalizer' : 'gallery');
            setCinemaActiveView(activeView, false);
        } else {
            const fallbackView = (artistGalleryActiveView === 'equalizer') ? 'equalizer' : 'vinyl';
            setCinemaActiveView(fallbackView, false);
        }
    }

    function initArtistGalleryFeature() {
        const btnSwitchGallery = document.getElementById('btn-switch-gallery');
        const btnSwitchVinyl = document.getElementById('btn-switch-vinyl');
        const btnSwitchEqualizer = document.getElementById('btn-switch-equalizer');

        if (btnSwitchGallery) {
            btnSwitchGallery.addEventListener('click', (e) => {
                e.stopPropagation();
                setCinemaActiveView('gallery', true);
            });
        }

        if (btnSwitchVinyl) {
            btnSwitchVinyl.addEventListener('click', (e) => {
                e.stopPropagation();
                setCinemaActiveView('vinyl', true);
            });
        }

        if (btnSwitchEqualizer) {
            btnSwitchEqualizer.addEventListener('click', (e) => {
                e.stopPropagation();
                // Asegurar que AudioContext esté inicializado y activo
                if (!audioCtx) initAudioNormalizationGraph();
                if (audioCtx && audioCtx.state === 'suspended') {
                    audioCtx.resume().catch(() => {});
                }
                setCinemaActiveView('equalizer', true);
            });
        }
    }


    // ==========================================================================
    // 📊 Motor Gráfico: Ecualizador de Espectro Real en Vivo con Reflejo Líquido
    // ==========================================================================
    let eqCanvas = null;
    let eqCtx = null;
    let eqAnimFrameId = null;
    let eqFftDataArray = null;
    const EQ_NUM_BARS = 36;
    const eqSmoothedBars = new Float32Array(EQ_NUM_BARS);
    const eqPeakBars = new Float32Array(EQ_NUM_BARS);
    const eqPeakDropSpeeds = new Float32Array(EQ_NUM_BARS);

    // Optimización de alto rendimiento: dimensiones cacheadas y límite a 60 FPS fijos
    let cachedEqDisplayW = 0;
    let cachedEqDisplayH = 0;
    let cachedEqDpr = 1;
    let lastEqFrameTimestamp = 0;
    const EQ_TARGET_FRAME_MS = 1000 / 60; // 16.6ms exactos
    let cachedWaterGrad = null;
    let cachedWaterLineGrad = null;

    const EQ_SEGMENT_COLORS = [
        '#ff1744', // 0: Rojo eléctrico base (< 0.16)
        '#ff6d00', // 1: Naranja intenso (< 0.35)
        '#ffd600', // 2: Amarillo vivo (< 0.54)
        '#00e676', // 3: Verde lima neón (< 0.72)
        '#00e5ff', // 4: Cian brillante (< 0.88)
        '#7c4dff'  // 5: Púrpura / Azul cima (>= 0.88)
    ];

    function getSegmentColorByFrac(frac) {
        if (frac < 0.16) return EQ_SEGMENT_COLORS[0];
        if (frac < 0.35) return EQ_SEGMENT_COLORS[1];
        if (frac < 0.54) return EQ_SEGMENT_COLORS[2];
        if (frac < 0.72) return EQ_SEGMENT_COLORS[3];
        if (frac < 0.88) return EQ_SEGMENT_COLORS[4];
        return EQ_SEGMENT_COLORS[5];
    }

    function updateEqualizerDimensions() {
        if (!eqCanvas) eqCanvas = document.getElementById('cinema-equalizer-canvas');
        if (!eqCanvas) return;
        const rect = eqCanvas.getBoundingClientRect();
        const displayW = Math.floor(rect.width);
        const displayH = Math.floor(rect.height);
        if (displayW <= 0 || displayH <= 0) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        cachedEqDisplayW = displayW;
        cachedEqDisplayH = displayH;
        cachedEqDpr = dpr;

        const targetW = Math.floor(displayW * dpr);
        const targetH = Math.floor(displayH * dpr);
        if (eqCanvas.width !== targetW || eqCanvas.height !== targetH) {
            eqCanvas.width = targetW;
            eqCanvas.height = targetH;
        }

        if (eqCtx) {
            const horizonY = Math.floor(displayH * 0.67);
            cachedWaterGrad = eqCtx.createLinearGradient(0, horizonY, 0, displayH);
            cachedWaterGrad.addColorStop(0, 'rgba(12, 24, 48, 0.35)');
            cachedWaterGrad.addColorStop(0.35, 'rgba(8, 16, 32, 0.20)');
            cachedWaterGrad.addColorStop(1, 'rgba(3, 5, 10, 0.75)');

            cachedWaterLineGrad = eqCtx.createLinearGradient(0, horizonY - 1, 0, horizonY + 3);
            cachedWaterLineGrad.addColorStop(0, 'rgba(255, 255, 255, 0.55)');
            cachedWaterLineGrad.addColorStop(0.4, 'rgba(80, 220, 255, 0.40)');
            cachedWaterLineGrad.addColorStop(1, 'rgba(0, 140, 255, 0.0)');
        }
    }

    window.addEventListener('resize', () => {
        if (artistGalleryActiveView === 'equalizer' && cinemaOverlay && cinemaOverlay.style.display === 'flex') {
            updateEqualizerDimensions();
        }
    }, { passive: true });

    function startCinemaEqualizer() {
        if (!eqCanvas) {
            eqCanvas = document.getElementById('cinema-equalizer-canvas');
            if (eqCanvas) eqCtx = eqCanvas.getContext('2d', { alpha: false });
        }
        if (!eqCanvas || !eqCtx) return;

        updateEqualizerDimensions();

        if (!audioCtx) initAudioNormalizationGraph();
        if (audioCtx && audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }

        if (analyserNode && !eqFftDataArray) {
            eqFftDataArray = new Uint8Array(analyserNode.frequencyBinCount);
        }

        if (!eqAnimFrameId && !document.hidden) {
            lastEqFrameTimestamp = 0;
            eqAnimFrameId = requestAnimationFrame(renderCinemaEqualizerFrame);
        }
    }

    function stopCinemaEqualizer() {
        if (eqAnimFrameId) {
            cancelAnimationFrame(eqAnimFrameId);
            eqAnimFrameId = null;
        }
    }

    function renderCinemaEqualizerFrame(timestamp) {
        if (artistGalleryActiveView !== 'equalizer' || !cinemaOverlay || cinemaOverlay.style.display !== 'flex' || document.hidden) {
            eqAnimFrameId = null;
            return;
        }

        if (!eqCanvas || !eqCtx) {
            eqAnimFrameId = null;
            return;
        }

        // Limitador suave: sólo en pantallas de muy alta tasa de refresco (>100Hz) evitando stutter a 60Hz
        if (timestamp && lastEqFrameTimestamp && (timestamp - lastEqFrameTimestamp) < 11.5) {
            eqAnimFrameId = requestAnimationFrame(renderCinemaEqualizerFrame);
            return;
        }
        lastEqFrameTimestamp = timestamp || performance.now();

        if (cachedEqDisplayW <= 0 || cachedEqDisplayH <= 0) {
            updateEqualizerDimensions();
            if (cachedEqDisplayW <= 0 || cachedEqDisplayH <= 0) {
                eqAnimFrameId = requestAnimationFrame(renderCinemaEqualizerFrame);
                return;
            }
        }

        const dpr = cachedEqDpr;
        const w = cachedEqDisplayW;
        const h = cachedEqDisplayH;

        eqCtx.save();
        eqCtx.scale(dpr, dpr);

        // Fondo oscuro con atmósfera sónica
        eqCtx.fillStyle = '#05060a';
        eqCtx.fillRect(0, 0, w, h);

        const isAudioPlaying = mainMusicAudio && !mainMusicAudio.paused && mainMusicAudio.currentTime > 0;

        if (isAudioPlaying && analyserNode && eqFftDataArray) {
            analyserNode.getByteFrequencyData(eqFftDataArray);
        } else if (!isAudioPlaying) {
            if (eqFftDataArray) eqFftDataArray.fill(0);
        }

        // Distribución logarítmica de frecuencias en EQ_NUM_BARS
        const binCount = eqFftDataArray ? eqFftDataArray.length : 512;
        const minBin = 1;
        const maxBin = Math.min(binCount - 1, 380);

        for (let i = 0; i < EQ_NUM_BARS; i++) {
            let targetVal = 0;
            if (isAudioPlaying && eqFftDataArray) {
                const p1 = i / EQ_NUM_BARS;
                const p2 = (i + 1) / EQ_NUM_BARS;
                const bStart = Math.floor(minBin * Math.pow(maxBin / minBin, p1));
                const bEnd = Math.max(bStart + 1, Math.floor(minBin * Math.pow(maxBin / minBin, p2)));

                let maxChunk = 0;
                let sumChunk = 0;
                let count = 0;
                for (let b = bStart; b < bEnd && b < binCount; b++) {
                    const v = eqFftDataArray[b];
                    if (v > maxChunk) maxChunk = v;
                    sumChunk += v;
                    count++;
                }
                const avgChunk = count > 0 ? (sumChunk / count) : 0;

                let bandGain = 1.0;
                if (i < 6) {
                    bandGain = 0.72;
                } else if (i < 15) {
                    bandGain = 0.68;
                } else if (i < 24) {
                    bandGain = 0.74;
                } else if (i < 30) {
                    bandGain = 0.88;
                } else {
                    bandGain = 1.05;
                }

                const rawEnergy = (avgChunk * 0.65 + maxChunk * 0.35);
                const normalized = Math.max(0, (rawEnergy - 35) / 195.0);
                targetVal = Math.min(0.88, Math.pow(normalized, 1.65) * bandGain);
            }

            const currentVal = eqSmoothedBars[i];
            const lerpSpeed = targetVal > currentVal ? 0.52 : 0.25;
            eqSmoothedBars[i] = currentVal + (targetVal - currentVal) * lerpSpeed;

            if (eqSmoothedBars[i] >= eqPeakBars[i]) {
                eqPeakBars[i] = eqSmoothedBars[i];
                eqPeakDropSpeeds[i] = 0;
            } else {
                eqPeakDropSpeeds[i] += 0.0024;
                eqPeakBars[i] = Math.max(0, eqPeakBars[i] - eqPeakDropSpeeds[i]);
            }
        }

        // Geometría del ecualizador
        const horizonY = Math.floor(h * 0.67);
        const maxBarH = horizonY - 14;
        const gap = 3.5;
        const totalGaps = (EQ_NUM_BARS + 1) * gap;
        const barW = Math.max(4, (w - totalGaps) / EQ_NUM_BARS);

        const segmentH = 3.2;
        const segmentGap = 1.4;
        const segStep = segmentH + segmentGap;
        const maxSegments = Math.floor(maxBarH / segStep);

        // 1. Barras superiores
        eqCtx.globalAlpha = 0.95;
        for (let i = 0; i < EQ_NUM_BARS; i++) {
            const x = gap + i * (barW + gap);
            const val = eqSmoothedBars[i];
            const peak = eqPeakBars[i];
            const numSegs = Math.floor(val * maxSegments);

            for (let s = 0; s < numSegs; s++) {
                const segFrac = s / maxSegments;
                const segY = horizonY - (s + 1) * segStep;
                eqCtx.fillStyle = getSegmentColorByFrac(segFrac);
                eqCtx.fillRect(x, segY, barW, segmentH);
            }

            if (peak > 0.04) {
                const peakSegIdx = Math.min(maxSegments - 1, Math.floor(peak * maxSegments));
                const peakY = horizonY - (peakSegIdx + 1) * segStep;
                const peakFrac = peakSegIdx / maxSegments;
                eqCtx.fillStyle = getSegmentColorByFrac(peakFrac);
                eqCtx.fillRect(x, peakY, barW, segmentH);
            }
        }

        // 2. Fondo ambiental de la masa de agua (gradiente precalculado sin allocations)
        const reflectionMaxH = h - horizonY;
        const timeSec = (timestamp || 0) * 0.0028;

        eqCtx.globalAlpha = 1.0;
        if (!cachedWaterGrad) updateEqualizerDimensions();
        if (cachedWaterGrad) {
            eqCtx.fillStyle = cachedWaterGrad;
            eqCtx.fillRect(0, horizonY, w, reflectionMaxH);
        }

        // 3. Superficie reflectante líquida optimizada (precalculada por fila)
        const maxRefSegs = Math.min(maxSegments, Math.floor((reflectionMaxH - 4) / segStep));
        const refRowData = [];
        for (let s = 0; s < maxRefSegs; s++) {
            const distFromWaterline = (s + 1) * segStep;
            const depthRatio = distFromWaterline / reflectionMaxH;
            refRowData.push({
                distFromWaterline,
                color: getSegmentColorByFrac(s / maxSegments),
                depthFade: Math.pow(Math.max(0, 1.0 - depthRatio), 0.70),
                refY: horizonY + distFromWaterline
            });
        }

        for (let i = 0; i < EQ_NUM_BARS; i++) {
            const x = gap + i * (barW + gap);
            const val = eqSmoothedBars[i];
            const numSegs = Math.min(maxRefSegs, Math.floor(val * maxSegments * 0.85));
            const barPhaseBase = timeSec * 1.8 + i * 0.32;

            for (let s = 0; s < numSegs; s++) {
                const row = refRowData[s];
                const wavePhase = row.distFromWaterline * 0.18 + barPhaseBase;
                const waveShift = Math.sin(wavePhase) * (2.2 + (row.distFromWaterline / reflectionMaxH) * 5.2);
                const shimmer = 0.86 + 0.14 * Math.cos(wavePhase * 1.25);
                const refAlpha = Math.max(0.08, Math.min(1.0, 0.72 * row.depthFade * shimmer));

                eqCtx.fillStyle = row.color;
                eqCtx.globalAlpha = refAlpha;
                eqCtx.fillRect(x + waveShift, row.refY, barW, segmentH);
            }
        }

        // 4. Línea de horizonte de agua
        eqCtx.globalAlpha = 1.0;
        if (cachedWaterLineGrad) {
            eqCtx.fillStyle = cachedWaterLineGrad;
            eqCtx.fillRect(0, horizonY - 1, w, 4);
        }

        // Ondas líquidas sutiles horizontales
        eqCtx.fillStyle = 'rgb(180, 235, 255)';
        for (let y = horizonY + 4; y < h - 4; y += 7) {
            const rowFrac = (y - horizonY) / reflectionMaxH;
            const waveOpacity = 0.09 * (1.0 - rowFrac);
            if (waveOpacity > 0.015) {
                const waveOffset = Math.sin(y * 0.28 + timeSec * 2.2) * 1.6;
                eqCtx.globalAlpha = waveOpacity;
                eqCtx.fillRect(0, y + waveOffset, w, 1);
            }
        }

        eqCtx.globalAlpha = 1.0;
        eqCtx.restore();
        eqAnimFrameId = requestAnimationFrame(renderCinemaEqualizerFrame);
    }

    function renderCinemaTrack(track) {
        if (!track) return;
        currentPlayingSong = track;
        if (cinemaCurrentTrackList && cinemaCurrentTrackList.length > 0) {
            const trackMatchIdx = cinemaCurrentTrackList.findIndex(t => t.title === track.title && t.artist === track.artist);
            if (trackMatchIdx !== -1) cinemaCurrentIndex = trackMatchIdx;
        }
        loadTrackSyncOffset(track);
        loadArtistGallery(track.artist, track.coverUrl);
        if (isCinemaAnalysisOpen) loadCinemaAnalysis(track);
        const cover = track.coverUrl || 'img/radios/hitfm.svg';
        if (cinemaBg) cinemaBg.style.backgroundImage = `url('${cover}')`;
        if (cinemaCover) cinemaCover.src = cover;
        if (cinemaTitleText) cinemaTitleText.textContent = cleanDisplayTitle(track.title, track.artist);
        if (cinemaArtist) cinemaArtist.textContent = track.artist;
        if (cinemaAlbum) cinemaAlbum.textContent = `${track.album || 'Álbum'} • ${formatBriefDate(track.releaseDate, track.releaseYear)}`;



        // Renderizado instantáneo con caché o carga con precarga
        if (cinemaLyrics) {
            currentCinemaActiveLine = -1;
            cinemaParsedLyrics = [];
            cinemaLyrics.scrollTop = 0;
            cinemaLyrics.scrollTo({ top: 0, behavior: 'instant' });

            const key = getTrackPreloadKey(track);
            const cachedDetail = preloadedDetailsCache.get(key);

            const applyLyricsData = (d) => {
                if (d && d.isInstrumental) {
                    cinemaParsedLyrics = [];
                    cinemaLyrics.innerHTML = `
                        <div class="cinema-instrumental-wrapper" style="text-align:center; padding:60px 20px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:16px;">
                            <div style="width:100px; height:100px; border-radius:50%; border:2px dashed rgba(255,255,255,0.2); display:flex; align-items:center; justify-content:center; background:radial-gradient(circle, rgba(99,102,241,0.2) 0%, rgba(0,0,0,0) 70%);">
                                <i class="fa-solid fa-compact-disc fa-spin" style="font-size:3.2rem; color:var(--primary, #6366f1); opacity:0.9; --fa-animation-duration: 9s;"></i>
                            </div>
                            <div>
                                <h3 style="font-size:1.35rem; font-weight:700; color:#fff; margin:0 0 6px 0; letter-spacing:0.5px;">Pista Instrumental</h3>
                                <p style="font-size:0.92rem; opacity:0.7; margin:0 0 16px 0; color:var(--text-muted);">Esta canción no contiene letra vocal registrada</p>
                                <button id="btn-cinema-unmark-inst" style="background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.18); border-radius:8px; padding:6px 14px; color:#c7d2fe; cursor:pointer; font-size:0.8rem; transition:all 0.2s;"><i class="fa-solid fa-arrows-rotate"></i> Buscar letra alternativa</button>
                            </div>
                        </div>
                    `;
                    updateCinemaSubsDurationBadge('Instrumental');
                    const btnUnmark = document.getElementById('btn-cinema-unmark-inst');
                    if (btnUnmark && btnCinemaReplaceSubs) {
                        btnUnmark.addEventListener('click', () => btnCinemaReplaceSubs.click());
                    }
                    return;
                }

                if (d && d.lyrics && d.lyrics.length > 0) {
                    const hasRealTimestamps = d.lyrics.some(l => (typeof l.seconds === 'number' && l.seconds > 0) || (l.time && l.time !== '00:00'));
                    cinemaParsedLyrics = d.lyrics.map((l, idx) => {
                        let sec = null;
                        if (typeof l.seconds === 'number') sec = l.seconds;
                        else if (l.time) {
                            const parts = l.time.split(':');
                            sec = parseInt(parts[0], 10) * 60 + parseFloat(parts[1] || 0);
                        } else if (!hasRealTimestamps) {
                            sec = null;
                        }
                        return { ...l, seconds: sec, index: idx, hasTimestamp: sec !== null };
                    });

                    renderCinemaLyricLines(false);
                    if (!hasRealTimestamps) {
                        const banner = document.createElement('div');
                        banner.className = 'plain-lyrics-banner';
                        banner.style.cssText = 'background:rgba(99,102,241,0.18); border:1px solid rgba(99,102,241,0.35); border-radius:8px; padding:8px 14px; margin-bottom:16px; font-size:0.82rem; color:#e0e7ff; text-align:center; box-shadow:0 4px 12px rgba(0,0,0,0.3);';
                        banner.innerHTML = '<i class="fa-solid fa-hand-pointer" style="margin-right:6px; color:#818cf8;"></i><strong>Letra en texto plano:</strong> Haz clic en una estrofa cuando suene para sincronizarla y pulsa 💾 para guardarla.';
                        cinemaLyrics.insertBefore(banner, cinemaLyrics.firstChild);
                    }
                    cinemaLyrics.scrollTop = 0;
                    cinemaLyrics.scrollTo({ top: 0, behavior: 'instant' });
                    requestAnimationFrame(() => {
                        if (cinemaLyrics && (!mainMusicAudio || mainMusicAudio.currentTime < 5)) {
                            cinemaLyrics.scrollTop = 0;
                        }
                    });
                    updateCinemaSubsDurationBadge(hasRealTimestamps ? null : 'Texto');

                    // (Auto-alineación bajo demanda: sólo al pulsar 🪄 Auto o por anclaje manual con 1 clic en la estrofa)

                    // Si hay líneas pendientes de traducir, auto-refrescar en 1.5s sin interrumpir la reproducción
                    const hasUntranslatedLines = d.lyrics.some(l => (l.text || '').trim().length > 3 && (!l.translation || l.translation.trim().length === 0));
                    if (hasUntranslatedLines) {
                        const trackTitleQuery = track.rawTitle || track.title;
                        setTimeout(() => {
                            if (currentPlayingSong && getTrackPreloadKey(currentPlayingSong) === key) {
                                fetch(`/api/track/detail?artist=${encodeURIComponent(track.artist)}&title=${encodeURIComponent(trackTitleQuery)}`)
                                    .then(r => r.json())
                                    .then(freshD => {
                                        if (freshD && freshD.lyrics && currentPlayingSong && getTrackPreloadKey(currentPlayingSong) === key) {
                                            preloadedDetailsCache.set(key, freshD);
                                            // Actualizar traducciones preservando la posición de scroll
                                            cinemaParsedLyrics = cinemaParsedLyrics.map((l, idx) => ({
                                                ...l,
                                                translation: freshD.lyrics[idx] ? freshD.lyrics[idx].translation : l.translation
                                            }));
                                            renderCinemaLyricLines(true);
                                        }
                                    }).catch(()=>{});
                            }
                        }, 1500);
                    }

                    // Listeners de desplazamiento manual gestionados globalmente
                } else {
                    updateCinemaSubsDurationBadge('--:--');
                    cinemaLyrics.innerHTML = `
                        <div style="text-align:center; padding:50px 20px; color:var(--text-muted); display:flex; flex-direction:column; align-items:center; gap:14px;">
                            <i class="fa-solid fa-microphone-slash" style="font-size:2.4rem; opacity:0.4;"></i>
                            <p style="font-size:1.05rem; margin:0;">No hay letra sincronizada disponible para esta canción.</p>
                            <div style="display:flex; justify-content:center; gap:10px; flex-wrap:wrap; margin-top:6px;">
                                <button id="btn-cinema-find-alt" style="background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.18); border-radius:8px; padding:7px 14px; color:#fff; cursor:pointer; font-size:0.83rem; display:flex; align-items:center; gap:6px;"><i class="fa-solid fa-arrows-rotate"></i> Buscar versión alternativa</button>
                                <button id="btn-cinema-mark-inst" style="background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.18); border-radius:8px; padding:7px 14px; color:#c7d2fe; cursor:pointer; font-size:0.83rem; display:flex; align-items:center; gap:6px;"><i class="fa-solid fa-compact-disc"></i> Marcar como Instrumental</button>
                            </div>
                        </div>
                    `;
                    const btnFindAlt = document.getElementById('btn-cinema-find-alt');
                    if (btnFindAlt && btnCinemaReplaceSubs) {
                        btnFindAlt.addEventListener('click', () => btnCinemaReplaceSubs.click());
                    }
                    const btnMarkInst = document.getElementById('btn-cinema-mark-inst');
                    if (btnMarkInst) {
                        btnMarkInst.addEventListener('click', async () => {
                            btnMarkInst.disabled = true;
                            btnMarkInst.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Guardando...';
                            try {
                                const res = await fetch('/api/lyrics/save-offset', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    credentials: 'include',
                                    body: JSON.stringify({
                                        artist: track.artist,
                                        title: track.title,
                                        rawTitle: track.rawTitle,
                                        isInstrumental: true
                                    })
                                });
                                const data = await res.json();
                                if (res.ok && data.success) {
                                    showSyncNotification('🎧 ¡Canción marcada como Instrumental con éxito!');
                                    const cachedDetail = preloadedDetailsCache.get(key);
                                    if (cachedDetail) {
                                        cachedDetail.isInstrumental = true;
                                        cachedDetail.lyrics = [];
                                    }
                                    applyLyricsData({ isInstrumental: true, lyrics: [] });
                                } else {
                                    showSyncNotification('⚠️ No se pudo guardar: ' + ((data && data.error) || 'Error'));
                                    btnMarkInst.disabled = false;
                                }
                            } catch(e) {
                                showSyncNotification('❌ Error de conexión al guardar como instrumental');
                                btnMarkInst.disabled = false;
                            }
                        });
                    }
                }
            };

            if (cachedDetail) {
                // ⚡ ¡Letras precargadas! Visualización instantánea sin spinner ni esperas
                applyLyricsData(cachedDetail);
            } else {
                cinemaLyrics.innerHTML = '<div style="text-align:center; padding:40px; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Cargando letra sincronizada...</div>';
                const trackTitleQuery = track.rawTitle || track.title;
                fetch(`/api/track/detail?artist=${encodeURIComponent(track.artist)}&title=${encodeURIComponent(trackTitleQuery)}`)
                    .then(r => r.json())
                    .then(d => {
                        if (d) preloadedDetailsCache.set(key, d);
                        if (currentPlayingSong && getTrackPreloadKey(currentPlayingSong) === key) {
                            applyLyricsData(d);
                        }
                    })
                    .catch((err) => {
                        console.error('Error detallado en renderCinemaTrack:', err);
                        cinemaLyrics.innerHTML = '<div style="text-align:center; padding:40px; color:var(--text-muted);"><i class="fa-solid fa-triangle-exclamation" style="font-size:2rem;margin-bottom:12px;opacity:0.4;"></i><p>No se pudo cargar la letra para esta canción.</p></div>';
                    });
            }
        }
    }

    
    // Click en Título / Artista / Portada en Modo Cine para abrir Ficha de Canción
    const handleOpenCinemaTrackModal = () => {
        if (cinemaCurrentTrackList && cinemaCurrentTrackList.length > 0) {
            const track = cinemaCurrentTrackList[cinemaCurrentIndex];
            if (track) openSongModal(track, 'tab-credits');
        } else if (currentPlayingSong) {
            openSongModal(currentPlayingSong, 'tab-credits');
        }
    };

    if (cinemaTitle) cinemaTitle.addEventListener('click', handleOpenCinemaTrackModal);
    if (cinemaArtist) cinemaArtist.addEventListener('click', handleOpenCinemaTrackModal);
    if (cinemaAlbum) cinemaAlbum.addEventListener('click', handleOpenCinemaTrackModal);
    if (cinemaCover) cinemaCover.addEventListener('click', handleOpenCinemaTrackModal);

    // Click en Título / Artista / Portada en Barra Flotante Inferior
    const handleOpenMusicBarModal = () => {
        if (currentPlayingSong) {
            openSongModal(currentPlayingSong, 'tab-credits');
        }
    };

    // Using existing musicBarTitle, musicBarArtist, musicBarCover from scope

    if (musicBarTitle) musicBarTitle.addEventListener('click', handleOpenMusicBarModal);
    if (musicBarArtist) musicBarArtist.addEventListener('click', handleOpenMusicBarModal);
    if (musicBarCover) musicBarCover.addEventListener('click', handleOpenMusicBarModal);

    if (btnCloseCinema) {
        btnCloseCinema.addEventListener('click', () => {
            closeCinemaMode();
        });
    }

    if (cinemaNext) {
        cinemaNext.addEventListener('click', () => {
            playNextTrack();
        });
    }

    if (cinemaPrev) {
        cinemaPrev.addEventListener('click', () => {
            playPrevTrack();
        });
    }

    if (cinemaPlay && mainMusicAudio) {
        cinemaPlay.addEventListener('click', () => {
            if (!currentPlayingSong || (!currentPlayingSong.audioUrl && (!mainMusicAudio.src || mainMusicAudio.src === '' || mainMusicAudio.src === window.location.href))) {
                if (currentPlayingSong) {
                    showSyncNotification(`⏳ Descargando versión de estudio para "${currentPlayingSong.title}"...`);
                    autoDownloadMissingTrack(currentPlayingSong);
                }
                return;
            }
            if (mainMusicAudio.paused) {
                mainMusicAudio.play();
                updateMusicBarState(true);
            } else {
                mainMusicAudio.pause();
                updateMusicBarState(false);
            }
            renderSongs();
        });
    }

    // Refresh Sync Button
    if (btnJellyfinSync) {
        btnJellyfinSync.addEventListener('click', () => {
            btnJellyfinSync.disabled = true;
            btnJellyfinSync.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sincronizando...';
            fetch('/api/jellyfin/refresh', { method: 'POST' })
                .then(r => r.json())
                .then(() => {
                    fetchPlaylists();
                    if (currentTab === 'Éxitos España') {
                        renderRetroHitsView();
                    }
                    btnJellyfinSync.innerHTML = '<i class="fa-solid fa-check"></i> Sincronizado';
                    setTimeout(() => {
                        btnJellyfinSync.disabled = false;
                        btnJellyfinSync.innerHTML = '<i class="fa-solid fa-rotate"></i> Sincronizar';
                    }, 2000);
                })
                .catch(() => {
                    btnJellyfinSync.disabled = false;
                    btnJellyfinSync.innerHTML = '<i class="fa-solid fa-rotate"></i> Sincronizar';
                });
        });
    }

    // Cerrar sesión
    const btnLogout = document.getElementById('btn-logout');
    if (btnLogout) {
        btnLogout.addEventListener('click', () => {
            fetch('/api/logout', { method: 'POST', credentials: 'include' })
                .finally(() => location.reload());
        });
    }

    // Salir de Modo Cine y Fullscreen con tecla Escape o cambio de fullscreen
    // (fuera del if(btnJellyfinSync) para garantizar que siempre se registran)
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && cinemaOverlay && cinemaOverlay.style.display === 'flex') {
            closeCinemaMode();
        }
    });

    document.addEventListener('fullscreenchange', () => {
        // Usar closeCinemaMode() para limpiar overflow y pausar vídeos correctamente
        if (!document.fullscreenElement && cinemaOverlay && cinemaOverlay.style.display === 'flex') {
            closeCinemaMode();
        }
    });

    // ==========================================================================
    // 📻 MOTOR DESCUBRIDOR DE ÉXITOS MULTI-LISTA & RADAR EN VIVO
    // ==========================================================================

    const retroState = {
        selectedList: 'Música viejuna',
        mode: 'radar', // 'radar', 'timeline' o 'dismissed'
        selectedYear: null,
        selectedStation: 'ALL',
        radarAirplayFilter: 'all',
        filter: 'missing', // 'missing', 'all', 'owned', 'dismissed'
        cachedCatalog: null,
        previewAudio: new Audio(),
        currentPreviewTrack: null,
        dismissedKeys: new Set(),
        dismissedCount: 0
    };

    function updateDismissedBadge() {
        const badge = document.getElementById('badge-dismissed-count');
        if (badge) {
            if (retroState.dismissedCount > 0) {
                badge.style.display = 'inline-block';
                badge.textContent = retroState.dismissedCount;
            } else {
                badge.style.display = 'none';
                badge.textContent = '';
            }
        }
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
            .replace(/\s*[\(\[][^)\]]*(feat\.?|featuring|with|version|remaster|remastered|edit|mix|live|en vivo|directo|album|single|radio|soundtrack|bso|ost|video|oficial|official|audio|lyric|lyrics|letra|clip|hd|4k|exclusivo|estreno|full)[^)\]]*[\)\]]/gi, '')
            .replace(/\s*-\s*.*(version|remaster|edit|mix|live|directo|remix|video|oficial|official|audio|lyric|lyrics|letra|clip).*/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    let recommendationPlaylists = [
        { id: 'Música viejuna', label: 'Música viejuna', icon: 'fa-radio', sub: 'Clásicos 1970-1999' },
        { id: 'Siglo XXI', label: 'Siglo XXI', icon: 'fa-rocket', sub: 'Hits 2000-2025' },
        { id: 'Dance', label: 'Dance', icon: 'fa-headphones', sub: 'Electrónica & EDM' },
        { id: 'Española', label: 'Española', icon: 'fa-guitar', sub: 'Pop & Rock Nacional' },
        { id: 'Música latina', label: 'Música latina', icon: 'fa-fire', sub: 'Salsa, Bachata & Latino' }
    ];

    let radarConfigLoaded = false;
    async function ensureRadarConfigLoaded() {
        if (radarConfigLoaded) return;
        try {
            const res = await fetch('/api/recommendations/config');
            if (res.ok) {
                const cfg = await res.json();
                if (Array.isArray(cfg.playlists) && cfg.playlists.length > 0) {
                    recommendationPlaylists = cfg.playlists;
                }
                radarConfigLoaded = true;
            }
        } catch (e) {
            console.warn('No se pudo cargar /api/recommendations/config, usando fallback local:', e.message);
        }
    }

    retroState.previewAudio.addEventListener('ended', () => {
        retroState.currentPreviewTrack = null;
        updatePreviewButtonsUi();
    });

    retroState.previewAudio.addEventListener('pause', () => {
        retroState.currentPreviewTrack = null;
        updatePreviewButtonsUi();
    });

    // Botón de cabecera para abrir Recomendaciones de la lista actual
    const btnOpenRecommendations = document.getElementById('btn-open-recommendations');
    if (btnOpenRecommendations) {
        btnOpenRecommendations.addEventListener('click', () => {
            if (currentTab !== 'Radio' && currentTab !== 'Éxitos España') {
                retroState.selectedList = currentTab;
            }
            currentTab = 'Éxitos España';
            selectPlaylistTab('Éxitos España');
            renderSongs();
        });
    }

    function updatePreviewButtonsUi() {
        document.querySelectorAll('.btn-retro-preview').forEach(btn => {
            const trackKey = btn.getAttribute('data-track-key');
            if (retroState.currentPreviewTrack === trackKey) {
                btn.classList.add('playing');
                btn.innerHTML = '<i class="fa-solid fa-pause"></i> Pausar';
            } else {
                btn.classList.remove('playing');
                btn.innerHTML = '<i class="fa-solid fa-play"></i> Escuchar';
            }
        });
    }

    async function toggleRetroPreview(artist, title, btnEl) {
        const trackKey = `${artist} - ${title}`;

        if (retroState.currentPreviewTrack === trackKey && !retroState.previewAudio.paused) {
            retroState.previewAudio.pause();
            retroState.currentPreviewTrack = null;
            updatePreviewButtonsUi();
            return;
        }

        if (mainMusicAudio && !mainMusicAudio.paused) mainMusicAudio.pause();
        if (liveRadioAudio && !liveRadioAudio.paused) liveRadioAudio.pause();

        btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Cargando...';

        try {
            const res = await fetch(`/api/recommendations/preview?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}`);
            if (!res.ok) throw new Error('Error buscando preescucha');
            const data = await res.json();

            if (data.previewUrl) {
                retroState.previewAudio.src = data.previewUrl;
                retroState.previewAudio.volume = 0.9;
                await retroState.previewAudio.play();
                retroState.currentPreviewTrack = trackKey;
                updatePreviewButtonsUi();
            } else {
                alert(`No se encontró fragmento oficial para "${title}".`);
                updatePreviewButtonsUi();
            }
        } catch(e) {
            console.error('Error en preescucha:', e);
            alert('No se pudo reproducir la preescucha.');
            updatePreviewButtonsUi();
        }
    }

    async function dismissRetroHit(artist, title, cardEl) {
        if (cardEl) cardEl.classList.add('dismissing');
        const k = normalizeSearchText(artist) + '_' + normalizeSearchText(cleanSongTitle(title));
        retroState.dismissedKeys.add(k);

        try {
            const res = await fetch('/api/recommendations/dismiss', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ artist, title, playlist: retroState.selectedList })
            });
            const data = await res.json();
            if (res.ok && data.success) {
                if (typeof data.totalDismissed === 'number') {
                    retroState.dismissedCount = data.totalDismissed;
                    updateDismissedBadge();
                }

                // Eliminar del DOM todas las tarjetas coincidentes con esta canción
                const targetNormArt = normalizeSearchText(artist);
                const targetNormTit = normalizeSearchText(cleanSongTitle(title));

                const matchingCards = [];
                document.querySelectorAll('.retro-card').forEach(c => {
                    const cardArt = c.querySelector('.retro-artist')?.textContent || '';
                    const cardTit = c.querySelector('.retro-title')?.textContent || '';
                    const cNormArt = normalizeSearchText(cardArt);
                    const cNormTit = normalizeSearchText(cleanSongTitle(cardTit));

                    const titleMatches = (cNormTit === targetNormTit) || 
                        (targetNormTit.length >= 4 && cNormTit.length >= 4 && (cNormTit.includes(targetNormTit) || targetNormTit.includes(cNormTit)));
                    
                    if (titleMatches) {
                        matchingCards.push(c);
                    }
                });

                if (matchingCards.length === 0 && cardEl) matchingCards.push(cardEl);

                matchingCards.forEach(c => {
                    c.style.transition = 'all 0.35s cubic-bezier(0.4, 0, 0.2, 1)';
                    c.style.opacity = '0';
                    c.style.transform = 'scale(0.85) translateY(20px)';
                    setTimeout(() => {
                        c.remove();
                        const grid = document.getElementById('radar-tracks-grid');
                        if (grid && grid.querySelectorAll('.retro-card').length === 0) {
                            grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-muted);"><p>No quedan más canciones en las sugerencias de esta vista.</p></div>';
                        }
                    }, 350);
                });

                showToastNotification(`🗑️ "${title}" omitida globalmente de todas las sugerencias.`);

                const bRetro = document.getElementById('badge-retro');
                if (bRetro && parseInt(bRetro.textContent, 10) > 0) {
                    bRetro.textContent = Math.max(0, parseInt(bRetro.textContent, 10) - matchingCards.length);
                }
            } else {
                if (cardEl) cardEl.classList.remove('dismissing');
                alert('No se pudo omitir la sugerencia: ' + (data?.error || 'Error desconocido'));
            }
        } catch(e) {
            if (cardEl) cardEl.classList.remove('dismissing');
            console.error('Error omitiendo:', e);
            alert('Error al omitir la pista: ' + e.message);
        }
    }

    async function restoreRetroHit(artist, title, cardEl) {
        const k = normalizeSearchText(artist) + '_' + normalizeSearchText(cleanSongTitle(title));
        retroState.dismissedKeys.delete(k);

        try {
            const res = await fetch('/api/recommendations/undismiss', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ artist, title, playlist: retroState.selectedList })
            });
            const data = await res.json();
            if (res.ok && data.success) {
                if (typeof data.totalDismissed === 'number') {
                    retroState.dismissedCount = data.totalDismissed;
                    updateDismissedBadge();
                }
                showToastNotification(`↩️ "${title}" restaurada a sugerencias.`);

                if (cardEl) {
                    cardEl.style.transition = 'all 0.35s ease';
                    cardEl.style.opacity = '0';
                    cardEl.style.transform = 'scale(0.85)';
                    setTimeout(() => {
                        cardEl.remove();
                        const grid = document.getElementById('dismissed-tracks-grid');
                        if (grid && grid.querySelectorAll('.retro-card').length === 0) {
                            grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-muted);"><i class="fa-solid fa-circle-check" style="font-size:2.5rem;color:#10b981;margin-bottom:12px;"></i><p style="font-size:1.05rem;font-weight:600;">No tienes ninguna canción ignorada.</p></div>';
                        }
                    }, 350);
                } else {
                    renderRetroHitsView();
                }
            }
        } catch(e) {
            console.error('Error restaurando:', e);
        }
    }

    async function downloadRetroHit(artist, title, cardEl, btnEl) {
        const origHtml = btnEl.innerHTML;
        btnEl.classList.add('loading');
        btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Descargando versión de estudio...';

        try {
            const res = await fetch('/api/recommendations/download', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ artist, title, playlist: retroState.selectedList })
            });

            const data = await res.json();
            if (res.ok && data.success) {
                cardEl.classList.add('owned');
                const actionsBox = cardEl.querySelector('.retro-card-actions');
                if (actionsBox) {
                    actionsBox.innerHTML = `
                        <span class="badge-owned-tag"><i class="fa-solid fa-check-circle"></i> ¡En tu colección!</span>
                        <button class="btn-retro-preview" data-track-key="${artist} - ${title}">
                            <i class="fa-solid fa-play"></i> Escuchar
                        </button>
                    `;
                    const prevBtn = actionsBox.querySelector('.btn-retro-preview');
                    if (prevBtn) {
                        prevBtn.addEventListener('click', () => toggleRetroPreview(artist, title, prevBtn));
                    }
                }

                showToastNotification(`🎉 "${title}" añadida con éxito a ${retroState.selectedList}`);
                fetchPlaylists();
            } else {
                alert('No se pudo descargar la pista: ' + (data.error || 'Error desconocido'));
                btnEl.classList.remove('loading');
                btnEl.innerHTML = origHtml;
            }
        } catch(e) {
            console.error('Error descargando hit:', e);
            alert('Error de conexión al descargar la pista.');
            btnEl.classList.remove('loading');
            btnEl.innerHTML = origHtml;
        }
    }

    function showToastNotification(msg) {
        let toast = document.getElementById('retro-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'retro-toast';
            toast.style.cssText = 'position:fixed;bottom:90px;right:24px;background:#10b981;color:#fff;padding:14px 20px;border-radius:12px;font-weight:700;font-size:0.92rem;box-shadow:0 8px 24px rgba(0,0,0,0.4);z-index:99999;display:flex;align-items:center;gap:10px;transition:all 0.3s ease;transform:translateY(100px);opacity:0;';
            document.body.appendChild(toast);
        }
        toast.innerHTML = `<i class="fa-solid fa-circle-check" style="font-size:1.2rem;"></i> ${msg}`;
        toast.style.transform = 'translateY(0)';
        toast.style.opacity = '1';
        setTimeout(() => {
            toast.style.transform = 'translateY(100px)';
            toast.style.opacity = '0';
        }, 4000);
    }

    async function renderRetroHitsView() {
        await ensureRadarConfigLoaded();
        const curList = retroState.selectedList || 'Música viejuna';
        const curMode = retroState.mode || 'radar';

        if (curMode === 'radar') {
            currentSectionTitle.innerHTML = `<i class="fa-solid fa-tower-broadcast" style="color: #10b981;"></i> Radar de Emisoras FM: ${curList}`;
            resultsCountText.textContent = `Radar en vivo para ${curList}...`;
        } else if (curMode === 'timeline') {
            currentSectionTitle.innerHTML = `<i class="fa-solid fa-trophy" style="color: #f59e0b;"></i> Catálogo Histórico de Éxitos: ${curList}`;
            resultsCountText.textContent = `Catálogo cronológico para ${curList}...`;
        } else if (curMode === 'dismissed') {
            currentSectionTitle.innerHTML = `<i class="fa-solid fa-eye-slash" style="color: #ef4444;"></i> Canciones Omitidas e Ignoradas`;
            resultsCountText.textContent = `Lista de sugerencias descartadas...`;
        }

        songsGrid.className = 'songs-grid';
        songsGrid.innerHTML = '';

        const wrapper = document.createElement('div');
        wrapper.id = 'retro-hits-main-wrapper';
        wrapper.style.gridColumn = '1 / -1';

        // 1. Selector de Lista / Género Musical (Chips Superiores)
        let playlistChipsHtml = '<div class="recommendation-playlists-bar" style="display:flex;gap:10px;margin-bottom:12px;overflow-x:auto;padding-bottom:6px;">';
        recommendationPlaylists.forEach(pl => {
            const isActive = pl.id === curList;
            playlistChipsHtml += `
                <button class="rec-playlist-chip ${isActive ? 'active' : ''}" data-rec-list="${pl.id}" style="display:flex;align-items:center;gap:8px;padding:8px 16px;border-radius:24px;border:1px solid ${isActive ? '#10b981' : 'rgba(255,255,255,0.12)'};background:${isActive ? 'rgba(16,185,129,0.18)' : 'rgba(255,255,255,0.04)'};color:${isActive ? '#10b981' : '#fff'};font-weight:600;font-size:0.86rem;cursor:pointer;white-space:nowrap;transition:all 0.2s ease;">
                    <i class="fa-solid ${pl.icon}"></i>
                    <span>${pl.label}</span>
                </button>
            `;
        });
        playlistChipsHtml += '</div>';

        // 2. Barra de Pestañas Principales (Radar FM / Catálogo Éxitos / Omitidas)
        let navTabsHtml = `
            <div class="retro-view-switch" style="display:flex;gap:10px;margin-bottom:18px;flex-wrap:wrap;border-bottom:1px solid rgba(255,255,255,0.08);padding-bottom:14px;">
                <button class="retro-switch-btn ${curMode === 'radar' ? 'active' : ''}" id="btn-mode-radar" style="font-size:0.86rem;padding:7px 16px;display:flex;align-items:center;gap:8px;">
                    <i class="fa-solid fa-tower-broadcast"></i> Radar FM en Directo
                </button>
                <button class="retro-switch-btn ${curMode === 'timeline' ? 'active' : ''}" id="btn-mode-timeline" style="font-size:0.86rem;padding:7px 16px;display:flex;align-items:center;gap:8px;">
                    <i class="fa-solid fa-trophy"></i> Catálogo de Éxitos
                </button>
                <button class="retro-switch-btn ${curMode === 'dismissed' ? 'active' : ''}" id="btn-mode-dismissed" style="font-size:0.86rem;padding:7px 16px;display:flex;align-items:center;gap:8px;border-color:rgba(239,68,68,0.3);color:${curMode === 'dismissed' ? '#fff' : '#f87171'};background:${curMode === 'dismissed' ? '#dc2626' : 'rgba(220,38,38,0.08)'};" title="Ver y recuperar canciones que omitiste">
                    <i class="fa-solid fa-eye-slash"></i> Omitidas / Ignoradas
                    <span id="badge-dismissed-count" style="display:${retroState.dismissedCount > 0 ? 'inline-block' : 'none'};background:rgba(0,0,0,0.35);padding:1px 7px;border-radius:10px;font-size:0.75rem;font-weight:700;margin-left:4px;">${retroState.dismissedCount || ''}</span>
                </button>
            </div>
        `;

        wrapper.innerHTML = playlistChipsHtml + navTabsHtml;
        songsGrid.appendChild(wrapper);

        // Listeners de los chips de lista
        wrapper.querySelectorAll('.rec-playlist-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const chosen = chip.getAttribute('data-rec-list');
                if (chosen && chosen !== retroState.selectedList) {
                    retroState.selectedList = chosen;
                    retroState.selectedStation = 'ALL';
                    renderRetroHitsView();
                }
            });
        });

        // Listeners de los botones de modo
        document.getElementById('btn-mode-radar')?.addEventListener('click', () => {
            retroState.mode = 'radar';
            renderRetroHitsView();
        });
        document.getElementById('btn-mode-timeline')?.addEventListener('click', () => {
            retroState.mode = 'timeline';
            renderRetroHitsView();
        });
        document.getElementById('btn-mode-dismissed')?.addEventListener('click', () => {
            retroState.mode = 'dismissed';
            renderRetroHitsView();
        });

        // Cargar contenido según la pestaña seleccionada
        if (curMode === 'radar') {
            renderRetroRadarView();
        } else if (curMode === 'timeline') {
            try {
                const res = await fetch(`/api/recommendations/catalog?playlist=${encodeURIComponent(curList)}`);
                if (!res.ok) throw new Error('Error cargando catálogo');
                const data = await res.json();
                renderTimelineContent(data, wrapper);
            } catch(e) {
                console.error('Error cargando catálogo:', e);
                wrapper.innerHTML += `<div style="text-align:center;padding:40px;color:#ef4444;"><p>Error cargando catálogo: ${e.message}</p></div>`;
            }
        } else if (curMode === 'dismissed') {
            renderDismissedRecommendationsView(wrapper);
        }
    }

    async function renderDismissedRecommendationsView(wrapper) {
        const curList = retroState.selectedList || 'Música viejuna';
        const container = document.createElement('div');
        container.id = 'dismissed-recommendations-wrapper';
        container.style.marginTop = '4px';

        container.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:12px;">
                <div>
                    <h3 style="color:#fff;font-size:1.1rem;font-weight:700;display:flex;align-items:center;gap:8px;margin:0;">
                        <i class="fa-solid fa-eye-slash" style="color:#ef4444;"></i> Canciones Omitidas e Ignoradas
                    </h3>
                    <p style="color:var(--text-muted);font-size:0.85rem;margin-top:3px;margin-bottom:0;">
                        Estas canciones no se volverán a recomendar ni aparecerán en el Radar FM. Si te equivocaste o quieres darles otra oportunidad, pulsa <strong>Restaurar</strong>.
                    </p>
                </div>
                <button class="retro-switch-btn" id="btn-refresh-dismissed" style="font-size:0.8rem;padding:6px 14px;color:#38bdf8;border-color:rgba(56,189,248,0.4);">
                    <i class="fa-solid fa-rotate-right"></i> Actualizar
                </button>
            </div>
            <div id="dismissed-tracks-grid" style="display:grid;grid-template-columns:repeat(auto-fill, minmax(280px, 1fr));gap:16px;">
                <div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-muted);">
                    <i class="fa-solid fa-spinner fa-spin" style="font-size:2rem;color:#ef4444;margin-bottom:12px;"></i>
                    <p>Cargando canciones ignoradas...</p>
                </div>
            </div>
        `;

        wrapper.appendChild(container);

        document.getElementById('btn-refresh-dismissed')?.addEventListener('click', () => {
            renderDismissedRecommendationsView(wrapper);
        });

        try {
            const res = await fetch('/api/recommendations/dismissed');
            if (!res.ok) throw new Error('Error consultando canciones omitidas');
            const data = await res.json();

            retroState.dismissedCount = data.count || (data.dismissed ? data.dismissed.length : 0);
            updateDismissedBadge();

            // Sincronizar dismissedKeys en memoria
            (data.dismissed || []).forEach(item => {
                const k = normalizeSearchText(item.artist) + '_' + normalizeSearchText(cleanSongTitle(item.title));
                retroState.dismissedKeys.add(k);
            });

            const grid = document.getElementById('dismissed-tracks-grid');
            if (!grid) return;
            grid.innerHTML = '';

            const list = data.dismissed || [];
            if (list.length === 0) {
                grid.innerHTML = `
                    <div style="grid-column:1/-1;text-align:center;padding:50px 20px;color:var(--text-muted);">
                        <i class="fa-solid fa-circle-check" style="font-size:3rem;color:#10b981;margin-bottom:14px;opacity:0.8;"></i>
                        <h4 style="color:#fff;font-size:1.15rem;margin-bottom:6px;">No tienes canciones omitidas</h4>
                        <p style="font-size:0.88rem;max-width:480px;margin:0 auto;">Todas las sugerencias del catálogo y las emisiones del Radar FM están totalmente habilitadas y activas.</p>
                    </div>
                `;
                return;
            }

            list.forEach(item => {
                const card = document.createElement('div');
                card.className = item.isOwned ? 'retro-card owned' : 'retro-card';

                const trackKey = `${item.artist} - ${item.title}`;
                const dateStr = item.dismissedAt ? new Date(item.dismissedAt).toLocaleDateString() : '';

                card.innerHTML = `
                    <div class="retro-card-header">
                        <div class="retro-cover-box">
                            <i class="fa-solid fa-record-vinyl retro-cover-icon" style="color:#ef4444;opacity:0.7;"></i>
                        </div>
                        <div class="retro-info">
                            <div class="retro-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
                            <div class="retro-artist" title="${escapeHtml(item.artist)}">${escapeHtml(item.artist)}</div>
                            <div class="retro-meta-row">
                                <span class="retro-badge-peak" style="border-color:rgba(239,68,68,0.4);color:#f87171;background:rgba(239,68,68,0.12);">
                                    <i class="fa-solid fa-ban"></i> Omitida ${dateStr ? 'el ' + dateStr : ''}
                                </span>
                                ${item.isOwned ? '<span class="badge-owned-tag"><i class="fa-solid fa-check"></i> En colección</span>' : ''}
                            </div>
                        </div>
                    </div>
                    <div class="retro-card-actions" style="justify-content:space-between;align-items:center;">
                        <button class="btn-retro-preview" data-track-key="${escapeHtml(trackKey)}">
                            <i class="fa-solid fa-play"></i> Escuchar
                        </button>
                        <button class="btn-retro-restore" style="background:#10b981;color:#fff;border:none;border-radius:8px;padding:6px 14px;font-size:0.82rem;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;transition:all 0.2s ease;">
                            <i class="fa-solid fa-rotate-left"></i> Restaurar
                        </button>
                    </div>
                `;

                const prevBtn = card.querySelector('.btn-retro-preview');
                if (prevBtn) {
                    prevBtn.addEventListener('click', () => {
                        toggleRetroPreview(item.artist, item.title, prevBtn);
                    });
                }

                const restoreBtn = card.querySelector('.btn-retro-restore');
                if (restoreBtn) {
                    restoreBtn.addEventListener('click', () => {
                        restoreRetroHit(item.artist, item.title, card);
                    });
                }

                grid.appendChild(card);
            });
        } catch(e) {
            console.error('Error cargando ignoradas:', e);
            const grid = document.getElementById('dismissed-tracks-grid');
            if (grid) grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:40px;color:#ef4444;"><p>Error cargando canciones omitidas: ${e.message}</p></div>`;
        }
    }

    function renderTimelineContent(data, container) {
        // Scroller horizontal de Años si hay datos por año
        if (data.yearsStats && data.yearsStats.length > 0) {
            const yearsBox = document.createElement('div');
            yearsBox.className = 'retro-years-scroller';

            const allYearsChip = document.createElement('div');
            allYearsChip.className = retroState.selectedYear === null ? 'retro-year-chip active' : 'retro-year-chip';
            allYearsChip.innerHTML = `<span>Todos</span><span class="retro-year-pct">${data.summary.globalPercentage}%</span>`;
            allYearsChip.addEventListener('click', () => {
                retroState.selectedYear = null;
                renderRetroHitsView();
            });
            yearsBox.appendChild(allYearsChip);

            data.yearsStats.forEach(stat => {
                const chip = document.createElement('div');
                chip.className = retroState.selectedYear === stat.year ? 'retro-year-chip active' : 'retro-year-chip';
                chip.innerHTML = `<span>${stat.year}</span><span class="retro-year-pct">${stat.percentage}%</span>`;
                chip.title = `${stat.year}: ${stat.owned} de ${stat.total} en tu colección (${stat.missing} faltantes)`;
                chip.addEventListener('click', () => {
                    retroState.selectedYear = stat.year;
                    renderRetroHitsView();
                });
                yearsBox.appendChild(chip);
            });

            container.appendChild(yearsBox);
        }

        // Barra de Filtro de Estado (Faltantes / Todos / Colección / Omitidas)
        const filterBar = document.createElement('div');
        filterBar.style.cssText = 'display:flex;gap:10px;margin-bottom:20px;flex-wrap:wrap;align-items:center;';

        const filterPills = [
            { id: 'missing', label: `Solo las que me faltan (${data.summary.totalMissing})`, icon: 'fa-star' },
            { id: 'owned', label: `En mi colección (${data.summary.totalOwned})`, icon: 'fa-check' },
            { id: 'dismissed', label: `Omitidas (${data.summary.totalDismissed || 0})`, icon: 'fa-eye-slash' },
            { id: 'all', label: `Todos los éxitos (${data.summary.totalHits})`, icon: 'fa-list' }
        ];

        filterPills.forEach(p => {
            const b = document.createElement('button');
            b.className = retroState.filter === p.id ? 'retro-switch-btn active' : 'retro-switch-btn';
            b.style.fontSize = '0.8rem';
            b.style.padding = '6px 14px';
            b.innerHTML = `<i class="fa-solid ${p.icon}"></i> ${p.label}`;
            b.addEventListener('click', () => {
                retroState.filter = p.id;
                renderRetroHitsView();
            });
            filterBar.appendChild(b);
        });

        const refreshRetroBtn = document.createElement('button');
        refreshRetroBtn.className = 'retro-switch-btn';
        refreshRetroBtn.style.fontSize = '0.8rem';
        refreshRetroBtn.style.padding = '6px 14px';
        refreshRetroBtn.style.marginLeft = 'auto';
        refreshRetroBtn.style.color = '#38bdf8';
        refreshRetroBtn.style.borderColor = 'rgba(56, 189, 248, 0.4)';
        refreshRetroBtn.innerHTML = '<i class="fa-solid fa-rotate"></i> Refrescar sugerencias';
        refreshRetroBtn.title = 'Volver a contrastar contra tu colección y archivos';
        refreshRetroBtn.addEventListener('click', () => {
            refreshRetroBtn.disabled = true;
            refreshRetroBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Contrastando...';
            renderRetroHitsView().finally(() => {
                showToastNotification('✅ Catálogo de sugerencias contrastado y actualizado');
            });
        });
        filterBar.appendChild(refreshRetroBtn);

        container.appendChild(filterBar);

        // Filtrar hits a mostrar
        let displayHits = data.hits || [];
        if (retroState.selectedYear) {
            displayHits = displayHits.filter(h => h.year === retroState.selectedYear);
        }
        if (retroState.filter === 'missing') {
            displayHits = displayHits.filter(h => !h.isOwned && !h.isDismissed);
        } else if (retroState.filter === 'owned') {
            displayHits = displayHits.filter(h => h.isOwned);
        } else if (retroState.filter === 'dismissed') {
            displayHits = displayHits.filter(h => h.isDismissed);
        }

        if (quickFilterQuery && quickFilterQuery.trim().length > 0) {
            const q = quickFilterQuery.toLowerCase();
            displayHits = displayHits.filter(h => 
                (h.title || '').toLowerCase().includes(q) || 
                (h.artist || '').toLowerCase().includes(q) ||
                (h.peak || '').toLowerCase().includes(q)
            );
        }

        const gridBox = document.createElement('div');
        gridBox.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill, minmax(280px, 1fr));gap:16px;';

        if (displayHits.length === 0) {
            gridBox.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 50px 20px; color: var(--text-muted);">
                    <i class="fa-solid fa-trophy" style="font-size: 2.8rem; color: #10b981; opacity: 0.4; margin-bottom: 12px;"></i>
                    <p style="font-size: 1.1rem; font-weight: 600;">¡Genial! Tienes todas las canciones seleccionadas en tu colección.</p>
                </div>
            `;
        } else {
            displayHits.forEach(hit => {
                const card = document.createElement('div');
                card.className = hit.isOwned ? 'retro-card owned' : 'retro-card';

                const trackKey = `${hit.artist} - ${hit.title}`;

                card.innerHTML = `
                    <div class="retro-card-header">
                        <div class="retro-cover-box">
                            <i class="fa-solid fa-record-vinyl retro-cover-icon"></i>
                        </div>
                        <div class="retro-info">
                            <div class="retro-title" title="${escapeHtml(hit.title)}">${escapeHtml(hit.title)}</div>
                            <div class="retro-artist" title="${escapeHtml(hit.artist)}">${escapeHtml(hit.artist)}</div>
                            <div class="retro-meta-row">
                                ${hit.peak ? `<span class="retro-badge-peak"><i class="fa-solid fa-crown"></i> ${escapeHtml(hit.peak)}</span>` : ''}
                                ${hit.year ? `<span class="retro-badge-year">${escapeHtml(hit.year)}</span>` : ''}
                            </div>
                        </div>
                    </div>
                    <div class="retro-card-actions" style="flex-wrap: wrap;">
                        <div style="display: flex; gap: 8px; align-items: center;">
                            <button class="btn-retro-preview" data-track-key="${escapeHtml(trackKey)}">
                                <i class="fa-solid fa-play"></i> Escuchar
                            </button>
                            <a href="https://open.spotify.com/search/${encodeURIComponent(hit.artist + ' ' + hit.title)}" target="_blank" class="btn-retro-spotify" title="Buscar y añadir en Spotify">
                                <i class="fa-brands fa-spotify"></i> Spotify
                            </a>
                        </div>
                        <div style="display: flex; gap: 8px; align-items: center;">
                            ${hit.isOwned 
                                ? '<span class="badge-owned-tag"><i class="fa-solid fa-check-circle"></i> En tu colección</span>' 
                                : hit.isDismissed
                                    ? `<button class="btn-retro-restore" title="Restaurar a sugerencias">
                                           <i class="fa-solid fa-rotate-left"></i> Restaurar
                                       </button>`
                                    : `<button class="btn-retro-add" title="Descargar directamente a tu biblioteca sin pasar por Spotify">
                                           <i class="fa-solid fa-cloud-arrow-down"></i> Directo
                                       </button>
                                       <button class="btn-retro-dismiss" title="No me gusta este tema, no volver a sugerir">
                                           <i class="fa-solid fa-eye-slash"></i> Omitir
                                       </button>`
                            }
                        </div>
                    </div>
                `;

                const previewBtn = card.querySelector('.btn-retro-preview');
                if (previewBtn) {
                    previewBtn.addEventListener('click', () => {
                        toggleRetroPreview(hit.artist, hit.title, previewBtn);
                    });
                }

                const addBtn = card.querySelector('.btn-retro-add');
                if (addBtn) {
                    addBtn.addEventListener('click', () => {
                        downloadRetroHit(hit.artist, hit.title, card, addBtn);
                    });
                }

                const dismissBtn = card.querySelector('.btn-retro-dismiss');
                if (dismissBtn) {
                    dismissBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        dismissRetroHit(hit.artist, hit.title, card);
                    });
                }

                const restoreBtn = card.querySelector('.btn-retro-restore');
                if (restoreBtn) {
                    restoreBtn.addEventListener('click', () => {
                        restoreRetroHit(hit.artist, hit.title, card);
                    });
                }

                gridBox.appendChild(card);
            });
        }

        container.appendChild(gridBox);
    }

    async function renderRetroRadarView(forceRefresh = false) {
        const wrapper = document.getElementById('retro-hits-main-wrapper') || document.querySelector('.retro-view-switch')?.parentNode || songsGrid.firstElementChild;
        if (!wrapper) return;

        const curList = retroState.selectedList || 'Música viejuna';
        const curStation = retroState.selectedStation || 'ALL';

        const chipsBar = wrapper.querySelector('.recommendation-playlists-bar');
        while (chipsBar && chipsBar.nextSibling) {
            wrapper.removeChild(chipsBar.nextSibling);
        }

        const radarContainer = document.createElement('div');
        radarContainer.innerHTML = `
            <!-- Barra de Filtros: Emisoras (izq) y Acciones/Frecuencia (der) -->
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px;margin-bottom:16px;flex-wrap:wrap;gap:12px;">
                <div id="radar-stations-filter-bar" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                    <button class="retro-switch-btn ${curStation === 'ALL' ? 'active' : ''}" data-station="ALL" style="font-size:0.8rem;padding:5px 12px;">
                        <i class="fa-solid fa-layer-group"></i> Todas las emisoras
                    </button>
                </div>
                <div id="radar-airplay-filter-bar" style="display:flex;gap:8px;align-items:center;">
                    <button class="retro-switch-btn" id="btn-refresh-radar" style="font-size:0.8rem;padding:5px 12px;color:#10b981;border-color:rgba(16,185,129,0.4);" title="Actualizar emisión en directo de la radio">
                        <i class="fa-solid fa-rotate-right"></i> Actualizar
                    </button>
                    <button class="retro-switch-btn ${retroState.radarAirplayFilter === 'frequent' ? 'active' : ''}" id="btn-radar-filter-frequent" style="font-size:0.8rem;padding:5px 12px;border-color:rgba(249,115,22,0.4);color:${retroState.radarAirplayFilter === 'frequent' ? '#fff' : '#fb923c'};background:${retroState.radarAirplayFilter === 'frequent' ? '#ea580c' : 'rgba(234,88,12,0.1)'};" title="Ocultar temas de relleno puntual y mostrar solo canciones con rotación frecuente (2 o más emisiones)">
                        <i class="fa-solid fa-fire"></i> Frecuentes
                    </button>
                    <button class="retro-switch-btn ${retroState.radarAirplayFilter === 'all' ? 'active' : ''}" id="btn-radar-filter-all" style="font-size:0.8rem;padding:5px 12px;" title="Ver todas las canciones emitidas en antena">
                        <i class="fa-solid fa-list-ul"></i> Todas
                    </button>
                </div>
            </div>
            <div id="radar-tracks-grid" style="display:grid;grid-template-columns:repeat(auto-fill, minmax(280px, 1fr));gap:16px;">
                <div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-muted);">
                    <i class="fa-solid fa-spinner fa-spin" style="font-size:2rem;color:#10b981;margin-bottom:12px;"></i>
                    <p>Capturando emisión en directo de emisoras...</p>
                </div>
            </div>
        `;

        wrapper.appendChild(radarContainer);

        document.getElementById('btn-refresh-radar')?.addEventListener('click', () => renderRetroRadarView(true));

        try {
            const forceParam = forceRefresh ? '&force=1' : '';
            const res = await fetch(`/api/recommendations/radio-radar?playlist=${encodeURIComponent(curList)}&station=${encodeURIComponent(curStation)}${forceParam}`);
            if (!res.ok) throw new Error('Error consultando radar');
            const data = await res.json();

            // Renderizar selector de emisoras ordenadas por repeticiones
            const stBar = document.getElementById('radar-stations-filter-bar');
            if (stBar && data.availableStations && data.availableStations.length > 0) {
                const totalFrequentAll = data.availableStations.reduce((sum, s) => sum + (s.frequentCount || 0), 0);
                stBar.innerHTML = `
                    <button class="retro-switch-btn ${curStation === 'ALL' ? 'active' : ''}" data-station="ALL" style="font-size:0.8rem;padding:5px 12px;" title="Todas las emisoras ordenadas por frecuencia de repetición">
                        <i class="fa-solid fa-layer-group"></i> Todas las emisoras ${totalFrequentAll > 0 ? `<span style="background:rgba(16,185,129,0.25);color:#10b981;padding:1px 6px;border-radius:10px;font-size:0.75rem;margin-left:4px;font-weight:700;">${totalFrequentAll}</span>` : ''}
                    </button>
                `;
                data.availableStations.forEach(st => {
                    const active = curStation === st.id;
                    const b = document.createElement('button');
                    b.className = active ? 'retro-switch-btn active' : 'retro-switch-btn';
                    b.style.fontSize = '0.8rem';
                    b.style.padding = '5px 12px';
                    const repBadge = (st.frequentCount && st.frequentCount > 0)
                        ? ` <span style="background:${active ? '#ea580c' : 'rgba(249,115,22,0.2)'};color:${active ? '#fff' : '#fb923c'};padding:1px 6px;border-radius:10px;font-size:0.75rem;margin-left:4px;font-weight:700;" title="${st.frequentCount} canciones en rotación frecuente"><i class="fa-solid fa-fire"></i> ${st.frequentCount}</span>`
                        : '';
                    b.innerHTML = `<i class="fa-solid fa-radio"></i> ${st.name}${repBadge}`;
                    b.title = `${st.name}: ${st.frequentCount || 0} éxitos repetidos, ${st.trackCount || 0} temas detectados`;
                    b.addEventListener('click', () => {
                        retroState.selectedStation = st.id;
                        renderRetroRadarView();
                    });
                    stBar.appendChild(b);
                });
                const allBtn = stBar.querySelector('button[data-station="ALL"]');
                if (allBtn) {
                    allBtn.addEventListener('click', () => {
                        retroState.selectedStation = 'ALL';
                        renderRetroRadarView();
                    });
                }
            }

            // Listeners de filtro de rotación
            document.getElementById('btn-radar-filter-frequent')?.addEventListener('click', () => {
                retroState.radarAirplayFilter = 'frequent';
                renderRetroRadarView();
            });
            document.getElementById('btn-radar-filter-all')?.addEventListener('click', () => {
                retroState.radarAirplayFilter = 'all';
                renderRetroRadarView();
            });

            const grid = document.getElementById('radar-tracks-grid');
            if (!grid) return;
            grid.innerHTML = '';

            // Descartar de la vista cualquier canción que ya esté en la colección
            let displayRadarTracks = (data.tracks || []).filter(t => !t.isOwned);

            // FILTRADO ESTRICTO DE EMISORA EN EL CLIENTE: Si el usuario seleccionó una emisora concreta, mostrar SOLO esa emisora
            if (curStation !== 'ALL') {
                displayRadarTracks = displayRadarTracks.filter(t => t.stationId === curStation);
            }

            // Filtrar canciones que hayan sido omitidas por el usuario
            displayRadarTracks = displayRadarTracks.filter(t => {
                const k = normalizeSearchText(t.artist) + '_' + normalizeSearchText(cleanSongTitle(t.title));
                return !retroState.dismissedKeys.has(k);
            });

            if (retroState.radarAirplayFilter === 'frequent') {
                displayRadarTracks = displayRadarTracks.filter(t => (t.playCount || 1) >= 2);
            }

            // Ordenación garantizada por repeticiones descendente (las más repetidas arriba de todo)
            displayRadarTracks.sort((a, b) => {
                const countA = a.playCount || 1;
                const countB = b.playCount || 1;
                if (countB !== countA) return countB - countA;
                if (a.isOwned !== b.isOwned) return a.isOwned ? 1 : -1;
                return (b.timestamp || 0) - (a.timestamp || 0);
            });

            if (displayRadarTracks.length === 0) {
                if (retroState.radarAirplayFilter === 'frequent' && data.tracks && data.tracks.length > 0) {
                    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-muted);">
                        <p style="font-weight:600;font-size:1.05rem;color:#fb923c;"><i class="fa-solid fa-fire"></i> Aún no hay temas con rotación repetida (+2 emisiones) en esta emisora.</p>
                        <p style="margin-top:6px;font-size:0.86rem;">El radar sigue muestreando en segundo plano. Puedes pulsar en "Todas" para ver todas las emisiones actuales.</p>
                    </div>`;
                } else {
                    grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-muted);"><p>No se encontraron canciones activas en la emisión en este momento.</p></div>';
                }
                return;
            }

            displayRadarTracks.forEach(track => {
                const card = document.createElement('div');
                card.className = track.isOwned ? 'retro-card owned' : 'retro-card';

                const coverHtml = track.coverUrl
                    ? `<img src="${escapeHtml(track.coverUrl)}" class="retro-cover-img" onerror="this.style.display='none';">`
                    : '<i class="fa-solid fa-record-vinyl retro-cover-icon"></i>';

                const trackKey = `${track.artist} - ${track.title}`;
                const stationLabel = track.stationName || 'Radio FM';

                card.innerHTML = `
                    <div class="retro-card-header">
                        <div class="retro-cover-box">
                            ${coverHtml}
                        </div>
                        <div class="retro-info">
                            <div class="retro-title" title="${escapeHtml(track.title)}">${escapeHtml(track.title)}</div>
                            <div class="retro-artist" title="${escapeHtml(track.artist)}">${escapeHtml(track.artist)}</div>
                            <div class="retro-meta-row">
                                <span class="retro-badge-peak" style="border-color:#38bdf8;color:#38bdf8;background:rgba(56,189,248,0.12);">
                                    <i class="fa-solid fa-radio"></i> ${escapeHtml(stationLabel)}
                                </span>
                                ${(function() {
                                    const pc = track.playCount || 1;
                                    if (pc >= 5) {
                                        return `<span class="retro-badge-peak" style="border-color:#ea580c;color:#fb923c;background:rgba(234,88,12,0.18);" title="Super Éxito en Alta Rotación: Ha sonado ${pc} veces en antena"><i class="fa-solid fa-fire"></i> ${pc} emisiones (Hit)</span>`;
                                    } else if (pc >= 2) {
                                        return `<span class="retro-badge-peak" style="border-color:#0284c7;color:#38bdf8;background:rgba(2,132,199,0.15);" title="Rotación Frecuente: Ha sonado ${pc} veces en antena"><i class="fa-solid fa-rotate"></i> ${pc} emisiones</span>`;
                                    } else {
                                        return `<span class="retro-badge-peak" style="border-color:rgba(255,255,255,0.12);color:var(--text-muted);background:rgba(255,255,255,0.04);" title="Detectada 1 vez en antena recientemente"><i class="fa-regular fa-clock"></i> 1 emisión</span>`;
                                    }
                                })()}
                            </div>
                        </div>
                    </div>
                    <div class="retro-card-actions" style="flex-wrap: wrap;">
                        <div style="display: flex; gap: 8px; align-items: center;">
                            <button class="btn-retro-preview" data-track-key="${escapeHtml(trackKey)}">
                                <i class="fa-solid fa-play"></i> Escuchar
                            </button>
                            <a href="https://open.spotify.com/search/${encodeURIComponent(track.artist + ' ' + track.title)}" target="_blank" class="btn-retro-spotify" title="Buscar y añadir en Spotify">
                                <i class="fa-brands fa-spotify"></i> Spotify
                            </a>
                        </div>
                        <div style="display: flex; gap: 8px; align-items: center;">
                            ${track.isOwned 
                                ? '<span class="badge-owned-tag"><i class="fa-solid fa-check-circle"></i> En tu colección</span>' 
                                : `<button class="btn-retro-add" title="Descargar directamente a tu biblioteca en ${curList}">
                                       <i class="fa-solid fa-cloud-arrow-down"></i> Directo
                                   </button>
                                   <button class="btn-retro-dismiss" title="Omitir sugerencia">
                                       <i class="fa-solid fa-eye-slash"></i> Omitir
                                   </button>`
                            }
                        </div>
                    </div>
                `;

                const prevBtn = card.querySelector('.btn-retro-preview');
                if (prevBtn) {
                    prevBtn.addEventListener('click', () => {
                        toggleRetroPreview(track.artist, track.title, prevBtn);
                    });
                }

                const addBtn = card.querySelector('.btn-retro-add');
                if (addBtn) {
                    addBtn.addEventListener('click', () => {
                        downloadRetroHit(track.artist, track.title, card, addBtn);
                    });
                }

                const dismissBtn = card.querySelector('.btn-retro-dismiss');
                if (dismissBtn) {
                    dismissBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        dismissRetroHit(track.artist, track.title, card);
                    });
                }

                grid.appendChild(card);
            });
        } catch(e) {
            console.error('Error cargando radar:', e);
            const grid = document.getElementById('radar-tracks-grid');
            if (grid) grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:30px;color:#ef4444;"><p>Error de conexión con la radio: ${e.message}</p></div>`;
        }
    }


    // ==========================================================================
    // 🎥 Integración YouTube & Modal Cambiar Audio (Y2Mate & Carga de Archivos)
    // ==========================================================================
    const modalReplaceAudio = document.getElementById('modal-replace-audio');
    const btnCloseReplaceAudio = document.getElementById('btn-close-replace-audio');
    const replaceAudioTrackName = document.getElementById('replace-audio-track-name');
    const btnReplaceSearchYt = document.getElementById('btn-replace-search-yt');
    const inputReplaceYtUrl = document.getElementById('input-replace-yt-url');
    const btnReplaceOpenY2mate = document.getElementById('btn-replace-open-y2mate');
    const btnTriggerFileSelect = document.getElementById('btn-trigger-file-select');
    const inputReplaceFile = document.getElementById('input-replace-file');
    const replaceSelectedFileInfo = document.getElementById('replace-selected-file-info');
    const replaceFileNameText = document.getElementById('replace-file-name-text');
    const replaceFileSizeText = document.getElementById('replace-file-size-text');
    const btnReplaceExecuteUpload = document.getElementById('btn-replace-execute-upload');
    const replaceUploadProgress = document.getElementById('replace-upload-progress');
    const replaceProgressText = document.getElementById('replace-progress-text');

    let trackToReplace = null;
    let selectedAudioFile = null;

    function getCurrentTargetTrack() {
        return currentPlayingSong || currentModalSong || (cinemaCurrentTrackList && cinemaCurrentTrackList[cinemaCurrentIndex]) || null;
    }

    function openReplaceAudioModal(track) {
        trackToReplace = track || getCurrentTargetTrack();
        if (!trackToReplace) {
            showSyncNotification('⚠️ No hay ninguna canción seleccionada');
            return;
        }

        const tTitle = trackToReplace.rawTitle || trackToReplace.title;
        const tArtist = trackToReplace.artist;
        const tCategory = trackToReplace.playlistName || currentTab || 'Siglo XXI';

        if (replaceAudioTrackName) {
            replaceAudioTrackName.textContent = `${tArtist} - ${tTitle} (${tCategory})`;
        }
        if (inputReplaceYtUrl) inputReplaceYtUrl.value = '';
        if (inputReplaceFile) inputReplaceFile.value = '';
        selectedAudioFile = null;
        if (replaceSelectedFileInfo) replaceSelectedFileInfo.style.display = 'none';
        if (btnReplaceExecuteUpload) btnReplaceExecuteUpload.disabled = true;
        if (replaceUploadProgress) replaceUploadProgress.style.display = 'none';

        if (modalReplaceAudio) {
            modalReplaceAudio.style.display = 'flex';
            setTimeout(() => modalReplaceAudio.classList.add('active'), 10);
        }
    }

    function closeReplaceAudioModal() {
        if (modalReplaceAudio) {
            modalReplaceAudio.classList.remove('active');
            setTimeout(() => {
                if (!modalReplaceAudio.classList.contains('active')) {
                    modalReplaceAudio.style.display = 'none';
                }
            }, 250);
        }
        trackToReplace = null;
        selectedAudioFile = null;
    }

    function getTrackPlaylistName(target) {
        let pName = (target && target.playlistName) ? target.playlistName : '';
        if (!pName && target) {
            const tArtist = normalizeText(target.artist);
            const tTitle = normalizeText(target.title || target.rawTitle);
            for (const [name, pTracks] of Object.entries(allPlaylists)) {
                if (pTracks && pTracks.some(t => normalizeText(t.artist) === tArtist && normalizeText(t.title || t.rawTitle) === tTitle)) {
                    pName = name;
                    break;
                }
            }
        }
        if (!pName) pName = currentTab || 'Siglo XXI';
        return pName;
    }

    function getSearchSuffixForTrack(target) {
        const pName = getTrackPlaylistName(target);
        const norm = normalizeText(pName);
        // Listas Española y Latina -> 'letra'
        if (norm.includes('espanol') || norm.includes('latina')) {
            return 'letra';
        }
        // Listas Viejuna, Siglo XXI y Dance -> 'lyrics'
        if (norm.includes('viejuna') || norm.includes('sigloxxi') || norm.includes('dance')) {
            return 'lyrics';
        }
        return 'letra';
    }

    function launchYouTubeSearch(track) {
        const target = track || getCurrentTargetTrack();
        if (!target) return;
        const tTitle = target.rawTitle || target.title;
        const suffix = getSearchSuffixForTrack(target);
        const query = `${target.artist} ${tTitle} ${suffix}`;
        window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, '_blank');
        showSyncNotification(`🔍 Búsqueda de "${target.title}" (${suffix}) abierta en YouTube`);
    }

    // Botón YouTube en Modo Cine
    
    // Botón directo a Y2Mate en Modo Cine
    const btnCinemaY2mate = document.getElementById('btn-cinema-y2mate');
    if (btnCinemaY2mate) {
        btnCinemaY2mate.addEventListener('click', async () => {
            let clipText = '';
            try {
                if (navigator.clipboard && navigator.clipboard.readText) {
                    clipText = (await navigator.clipboard.readText() || '').trim();
                }
            } catch(e) {}

            if (clipText && (clipText.includes('youtube.com') || clipText.includes('youtu.be'))) {
                window.open(`https://en2.y2mate.is/app-xeio/?url=${encodeURIComponent(clipText)}`, '_blank');
                showSyncNotification('⚡ Abriendo Y2Mate con tu enlace copiado de YouTube');
            } else {
                window.open('https://en2.y2mate.is/app-xeio/', '_blank');
                showSyncNotification('↗️ Abriendo Y2Mate para convertir a MP3');
            }
        });
    }

    const btnCinemaYtSearch = document.getElementById('btn-cinema-yt-search');
    if (btnCinemaYtSearch) {
        btnCinemaYtSearch.addEventListener('click', () => launchYouTubeSearch());
    }

    // Botón Cambiar Audio en Modo Cine
    const btnCinemaOpenReplaceModal = document.getElementById('btn-cinema-open-replace-modal');
    if (btnCinemaOpenReplaceModal) {
        btnCinemaOpenReplaceModal.addEventListener('click', () => openReplaceAudioModal());
    }

    // Botones en el Modal de Detalles de Canción
    const btnModalYtSearch = document.getElementById('btn-modal-yt-search');
    if (btnModalYtSearch) {
        btnModalYtSearch.addEventListener('click', () => launchYouTubeSearch(currentModalSong));
    }

    const btnModalChangeAudio = document.getElementById('btn-modal-change-audio');
    if (btnModalChangeAudio) {
        btnModalChangeAudio.addEventListener('click', () => openReplaceAudioModal(currentModalSong));
    }

    // Acciones dentro del Modal de Reemplazo
    if (btnCloseReplaceAudio) {
        btnCloseReplaceAudio.addEventListener('click', closeReplaceAudioModal);
    }
    if (modalReplaceAudio) {
        modalReplaceAudio.addEventListener('click', (e) => {
            if (e.target === modalReplaceAudio) closeReplaceAudioModal();
        });
    }

    if (btnReplaceSearchYt) {
        btnReplaceSearchYt.addEventListener('click', () => launchYouTubeSearch(trackToReplace));
    }

    if (btnReplaceOpenY2mate) {
        btnReplaceOpenY2mate.addEventListener('click', () => {
            const rawVal = inputReplaceYtUrl ? inputReplaceYtUrl.value.trim() : '';
            if (rawVal) {
                // Al pasar ?url= a Y2Mate, convert.js rellena txtUrl y arranca la conversión directamente
                window.open(`https://en2.y2mate.is/app-xeio/?url=${encodeURIComponent(rawVal)}`, '_blank');
                showSyncNotification('⚡ Abriendo Y2Mate con tu enlace de YouTube listo para convertir');
            } else {
                window.open('https://en2.y2mate.is/app-xeio/', '_blank');
                showSyncNotification('↗️ Abriendo Y2Mate');
            }
        });
    }

    // Selección de archivo local
    if (btnTriggerFileSelect && inputReplaceFile) {
        btnTriggerFileSelect.addEventListener('click', () => inputReplaceFile.click());
    }

    if (inputReplaceFile) {
        inputReplaceFile.addEventListener('change', (e) => {
            const files = e.target.files;
            if (files && files.length > 0) {
                selectedAudioFile = files[0];
                const sizeMb = (selectedAudioFile.size / (1024 * 1024)).toFixed(2);
                if (replaceFileNameText) replaceFileNameText.textContent = selectedAudioFile.name;
                if (replaceFileSizeText) replaceFileSizeText.textContent = `(${sizeMb} MB)`;
                if (replaceSelectedFileInfo) replaceSelectedFileInfo.style.display = 'flex';
                if (btnReplaceExecuteUpload) btnReplaceExecuteUpload.disabled = false;
            }
        });
    }

    // Subir y reemplazar en la biblioteca
    if (btnReplaceExecuteUpload) {
        btnReplaceExecuteUpload.addEventListener('click', async () => {
            if (!selectedAudioFile || !trackToReplace) return;

            btnReplaceExecuteUpload.disabled = true;
            if (replaceUploadProgress) replaceUploadProgress.style.display = 'block';
            if (replaceProgressText) replaceProgressText.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Subiendo archivo al servidor OMEN...';

            const tArtist = trackToReplace.artist;
            const tTitle = trackToReplace.rawTitle || trackToReplace.title;
            const tCategory = trackToReplace.playlistName || currentTab || 'Siglo XXI';

            try {
                const uploadUrl = `/api/track/upload-replace?artist=${encodeURIComponent(tArtist)}&title=${encodeURIComponent(tTitle)}&category=${encodeURIComponent(tCategory)}`;
                const response = await fetch(uploadUrl, {
                    method: 'POST',
                    body: selectedAudioFile,
                    headers: {
                        'Content-Type': 'application/octet-stream'
                    }
                });

                const data = await response.json();
                if (data.success && data.relUrl) {
                    if (replaceProgressText) replaceProgressText.innerHTML = '<i class="fa-solid fa-check" style="color:var(--spotify-green);"></i> ¡Audio guardado y sincronizado!';

                    // 1. Restablecer desfase a 0.0s en memoria y almacenamiento local
                    const key = `offset_${normalizeText(tArtist)}_${normalizeText(trackToReplace.title)}`;
                    safeStorage.setItem(key, '0.0');
                    lyricsSyncOffset = 0.0;
                    updateLyricsSyncOffset(0.0);

                    // 2. Actualizar referencia de la canción
                    trackToReplace.audioUrl = data.relUrl;
                    if (trackToReplace.videoItem) trackToReplace.videoItem.streamUrl = data.relUrl;

                    // 3. Recargar inmediatamente la reproducción si es la canción actual
                    if (mainMusicAudio) {
                        mainMusicAudio.pause();
                        mainMusicAudio.src = `${data.relUrl}?t=${Date.now()}`;
                        mainMusicAudio.currentTime = 0;
                        mainMusicAudio.load();
                        try {
                            await mainMusicAudio.play();
                            updateMusicBarState(true);
                        } catch(err) {
                            setTimeout(() => {
                                mainMusicAudio.play().then(() => updateMusicBarState(true)).catch(()=>{});
                            }, 150);
                        }
                    }

                    // 4. Si estamos en Modo Cine, recargar pantalla
                    if (cinemaOverlay && cinemaOverlay.style.display === 'flex') {
                        renderCinemaTrack(trackToReplace);
                    }

                    renderSongs();
                    showSyncNotification(`✨ ¡Audio reemplazado correctamente con tu archivo para "${trackToReplace.title}"!`);

                    setTimeout(() => {
                        closeReplaceAudioModal();
                    }, 1200);
                } else {
                    throw new Error(data.error || 'Error al procesar el archivo');
                }
            } catch(uploadErr) {
                console.error('Error subiendo audio:', uploadErr);
                if (replaceProgressText) replaceProgressText.innerHTML = `<span style="color:#ef4444;"><i class="fa-solid fa-triangle-exclamation"></i> ${uploadErr.message}</span>`;
                btnReplaceExecuteUpload.disabled = false;
                showSyncNotification(`❌ Error: ${uploadErr.message}`);
            }
        });
    }

    // ==========================================================================
    // ➕ Añadir Canción Manualmente (sin Spotify: YouTube o archivo MP3)
    // ==========================================================================
    function initAddManualTrackFeature() {
        const btnOpen = document.getElementById('btn-open-add-track');
        const modal = document.getElementById('modal-add-track');
        const btnClose = document.getElementById('btn-close-add-track');
        const selectPlaylist = document.getElementById('select-add-track-playlist');
        const inputArtist = document.getElementById('input-add-track-artist');
        const inputTitle = document.getElementById('input-add-track-title');
        const inputUrl = document.getElementById('input-add-track-url');
        const btnSearchYt = document.getElementById('btn-add-track-search-yt');
        const panelUrl = document.getElementById('add-track-panel-url');
        const panelFile = document.getElementById('add-track-panel-file');
        const inputFile = document.getElementById('input-add-track-file');
        const btnSelectFile = document.getElementById('btn-add-track-select-file');
        const fileInfoBox = document.getElementById('add-track-selected-file-info');
        const fileNameText = document.getElementById('add-track-file-name-text');
        const fileSizeText = document.getElementById('add-track-file-size-text');
        const statusMsg = document.getElementById('add-track-status-msg');
        const btnSubmit = document.getElementById('btn-submit-add-track');

        if (!btnOpen || !modal) return;

        let addMode = 'url';
        let selectedFile = null;

        function setStatus(msg, type = 'info') {
            if (!statusMsg) return;
            statusMsg.style.display = 'block';
            statusMsg.innerHTML = msg;
            if (type === 'error') {
                statusMsg.style.color = '#f87171';
                statusMsg.style.background = 'rgba(248, 113, 113, 0.12)';
            } else if (type === 'success') {
                statusMsg.style.color = '#4ade80';
                statusMsg.style.background = 'rgba(74, 222, 128, 0.12)';
            } else {
                statusMsg.style.color = '#38bdf8';
                statusMsg.style.background = 'rgba(56, 189, 248, 0.12)';
            }
        }

        function setMode(mode) {
            addMode = mode;
            modal.querySelectorAll('.add-track-mode-btn').forEach(b => {
                b.classList.toggle('active', b.getAttribute('data-add-mode') === mode);
            });
            if (panelUrl) panelUrl.style.display = mode === 'url' ? 'block' : 'none';
            if (panelFile) panelFile.style.display = mode === 'file' ? 'block' : 'none';
        }

        function openModal() {
            const validLists = ['Música viejuna', 'Siglo XXI', 'Española', 'Dance', 'Música latina'];
            if (selectPlaylist && validLists.includes(currentTab)) {
                selectPlaylist.value = currentTab;
            }
            if (inputArtist) inputArtist.value = '';
            if (inputTitle) inputTitle.value = '';
            if (inputUrl) inputUrl.value = '';
            selectedFile = null;
            if (inputFile) inputFile.value = '';
            if (fileInfoBox) fileInfoBox.style.display = 'none';
            if (statusMsg) statusMsg.style.display = 'none';
            setMode('url');

            modal.style.display = 'flex';
            setTimeout(() => modal.classList.add('active'), 10);
            if (inputArtist) setTimeout(() => inputArtist.focus(), 80);
        }

        function closeModal() {
            modal.classList.remove('active');
            setTimeout(() => { modal.style.display = 'none'; }, 200);
        }

        btnOpen.addEventListener('click', openModal);
        if (btnClose) btnClose.addEventListener('click', closeModal);
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeModal();
        });

        modal.querySelectorAll('.add-track-mode-btn').forEach(btn => {
            btn.addEventListener('click', () => setMode(btn.getAttribute('data-add-mode') || 'url'));
        });

        if (btnSearchYt) {
            btnSearchYt.addEventListener('click', () => {
                const q = `${(inputArtist ? inputArtist.value : '').trim()} ${(inputTitle ? inputTitle.value : '').trim()} audio`.trim();
                window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(q || 'musica')}`, '_blank', 'noopener');
            });
        }

        if (btnSelectFile && inputFile) {
            btnSelectFile.addEventListener('click', () => inputFile.click());
            inputFile.addEventListener('change', (e) => {
                const f = e.target.files && e.target.files[0];
                if (!f) return;
                selectedFile = f;
                if (fileNameText) fileNameText.textContent = f.name;
                if (fileSizeText) fileSizeText.textContent = `(${(f.size / (1024 * 1024)).toFixed(2)} MB)`;
                if (fileInfoBox) fileInfoBox.style.display = 'flex';
                // Si el nombre del archivo tiene formato "Artista - Título.mp3" y los campos están vacíos, autocompletarlos
                if (inputArtist && inputTitle && !inputArtist.value.trim() && !inputTitle.value.trim()) {
                    const base = f.name.replace(/\.[^.]+$/, '');
                    const dashIdx = base.indexOf(' - ');
                    if (dashIdx !== -1) {
                        inputArtist.value = base.slice(0, dashIdx).trim();
                        inputTitle.value = base.slice(dashIdx + 3).trim();
                    }
                }
            });
        }

        if (btnSubmit) {
            btnSubmit.addEventListener('click', async () => {
                const playlist = selectPlaylist ? selectPlaylist.value : 'Música viejuna';
                const artist = (inputArtist ? inputArtist.value : '').trim();
                const title = (inputTitle ? inputTitle.value : '').trim();

                if (!artist || !title) {
                    setStatus('⚠️ Indica el Artista y el Título de la canción.', 'error');
                    return;
                }
                if (addMode === 'file' && !selectedFile) {
                    setStatus('⚠️ Selecciona primero un archivo de audio desde tu equipo.', 'error');
                    return;
                }

                btnSubmit.disabled = true;
                btnSubmit.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Procesando...';

                try {
                    let res = null;
                    if (addMode === 'file') {
                        setStatus('<i class="fa-solid fa-spinner fa-spin"></i> Subiendo y convirtiendo a MP3 en OMEN...', 'info');
                        const uploadUrl = `/api/track/add-manual-upload?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}&playlist=${encodeURIComponent(playlist)}`;
                        res = await fetch(uploadUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/octet-stream' },
                            credentials: 'include',
                            body: selectedFile
                        });
                    } else {
                        const urlVal = (inputUrl ? inputUrl.value : '').trim();
                        setStatus(`<i class="fa-solid fa-spinner fa-spin"></i> ${urlVal ? 'Descargando audio desde el enlace' : 'Buscando y descargando audio automáticamente'} (puede tardar 15-40s)...`, 'info');
                        res = await fetch('/api/track/add-manual-url', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            credentials: 'include',
                            body: JSON.stringify({ artist, title, playlist, url: urlVal || null })
                        });
                    }

                    const data = await res.json().catch(() => null);
                    if (!res.ok || !data || !data.success) {
                        throw new Error((data && data.error) || `Error del servidor (HTTP ${res.status})`);
                    }

                    setStatus(`✅ ¡"${escapeHtml(data.title)}" añadida a ${escapeHtml(data.playlist)}!`, 'success');
                    showSyncNotification(`✅ Canción añadida: ${data.artist} - ${data.title} [${data.playlist}]`);
                    fetchPlaylists();
                    setTimeout(closeModal, 1100);
                } catch(err) {
                    setStatus('❌ ' + escapeHtml(err.message), 'error');
                } finally {
                    btnSubmit.disabled = false;
                    btnSubmit.innerHTML = '<i class="fa-solid fa-plus"></i> Añadir a la Biblioteca';
                }
            });
        }
    }

    // Inicializar características complementarias una vez que todo el DOM está listo
    initCoverChangeFeature();
    initEditTitleFeature();
    initAddManualTrackFeature();
        // Inicializar botón de análisis en Modo Cine
    const btnCinemaAnalysis = document.getElementById('btn-cinema-analysis');
    const btnCinemaCloseAnalysis = document.getElementById('btn-cinema-close-analysis');
    if (btnCinemaAnalysis) {
        btnCinemaAnalysis.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleCinemaAnalysis();
        });
    }
    if (btnCinemaCloseAnalysis) {
        btnCinemaCloseAnalysis.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleCinemaAnalysis(false);
        });
    }

    // ==========================================================================
    // 📡 Puente de Control Remoto SSE (para kiosko tablet)
    // ==========================================================================
    let remoteAutoplayBlocked = false;
    let remoteEventSource = null;
    let remoteStatePublishTimer = null;

    function buildRemoteStatePayload() {
        const isPlaying = Boolean(mainMusicAudio && !mainMusicAudio.paused && !mainMusicAudio.ended && currentPlayingSong);
        const cinemaOpen = Boolean(cinemaOverlay && cinemaOverlay.style.display === 'flex');
        return {
            playing: isPlaying,
            autoplayBlocked: remoteAutoplayBlocked,
            title: currentPlayingSong ? cleanDisplayTitle(currentPlayingSong.title, currentPlayingSong.artist) : '',
            artist: currentPlayingSong ? (currentPlayingSong.artist || '') : '',
            playlist: (currentPlayingSong && currentPlayingSong.playlistName) || currentTab || '',
            mode: playbackMode || 'idle',
            coverUrl: (currentPlayingSong && currentPlayingSong.coverUrl) || null,
            volume: mainMusicAudio ? Number(mainMusicAudio.volume.toFixed(2)) : 0.85,
            muted: mainMusicAudio ? Boolean(mainMusicAudio.muted) : false,
            cinema: cinemaOpen,
            clientName: 'PC-MSI'
        };
    }

    function publishRemoteStateNow() {
        try {
            fetch('/api/remote/state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(buildRemoteStatePayload()),
                keepalive: true
            }).catch(() => {});
        } catch (e) {}
    }

    function scheduleRemoteStatePublish() {
        if (remoteStatePublishTimer) clearTimeout(remoteStatePublishTimer);
        remoteStatePublishTimer = setTimeout(publishRemoteStateNow, 120);
    }

    function handleRemoteCommand(cmd) {
        if (!cmd || !cmd.action) return;
        const action = String(cmd.action).toLowerCase();

        // Evitar doble disparo si el arranque por URL ya inició exactamente esta orden hace <6 s
        if (cmd.fromLaunch && hasAutoStarted && (Date.now() - lastAutoStartAt < 6000) && currentPlayingSong) {
            if (action === 'playlist' || action === 'party' || action === 'play') {
                scheduleRemoteStatePublish();
                return;
            }
        }

        const safePlay = () => {
            if (!mainMusicAudio) return;
            if (!audioCtx) initAudioNormalizationGraph();
            else if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
            const p = mainMusicAudio.play();
            if (p && typeof p.then === 'function') {
                p.then(() => {
                    remoteAutoplayBlocked = false;
                    updateMusicBarState(true);
                }).catch(err => {
                    if (err && err.name === 'NotAllowedError') remoteAutoplayBlocked = true;
                    updateMusicBarState(false);
                });
            }
        };

        if (action === 'toggle') {
            if (!currentPlayingSong) {
                if (allPlaylists[currentTab] && allPlaylists[currentTab].length > 0) startPlaylistShuffle(currentTab);
                else startPartyDjMode();
            } else if (mainMusicAudio && mainMusicAudio.paused) {
                safePlay();
            } else if (mainMusicAudio) {
                mainMusicAudio.pause();
                updateMusicBarState(false);
            }
        } else if (action === 'play') {
            if (!currentPlayingSong) {
                if (allPlaylists[currentTab] && allPlaylists[currentTab].length > 0) startPlaylistShuffle(currentTab);
                else startPartyDjMode();
            } else {
                safePlay();
            }
        } else if (action === 'pause') {
            if (mainMusicAudio) mainMusicAudio.pause();
            updateMusicBarState(false);
        } else if (action === 'next') {
            playNextTrack();
        } else if (action === 'prev') {
            playPrevTrack();
        } else if (action === 'party') {
            startPartyDjMode();
            if (cmd.cine && currentPlayingSong) openCinemaMode(currentPlayingSong, activePlaylistQueue);
        } else if (action === 'playlist') {
            const resolved = resolvePlaylistName(String(cmd.value || ''));
            if (resolved === '__PARTY__') {
                startPartyDjMode();
            } else if (resolved) {
                if (typeof selectPlaylistTab === 'function') selectPlaylistTab(resolved);
                startPlaylistShuffle(resolved);
            }
            if (cmd.cine && currentPlayingSong) openCinemaMode(currentPlayingSong, activePlaylistQueue);
        } else if (action === 'volume' && mainMusicAudio) {
            const v = Math.max(0, Math.min(1, Number(cmd.value)));
            if (!Number.isNaN(v)) {
                mainMusicAudio.volume = v;
                if (musicVolSlider) musicVolSlider.value = String(v);
                scheduleRemoteStatePublish();
            }
        } else if (action === 'mute' && mainMusicAudio) {
            mainMusicAudio.muted = typeof cmd.value === 'boolean' ? cmd.value : !mainMusicAudio.muted;
            if (musicBtnMute) {
                musicBtnMute.innerHTML = mainMusicAudio.muted ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
            }
            scheduleRemoteStatePublish();
        } else if (action === 'stop') {
            if (mainMusicAudio) {
                try { mainMusicAudio.pause(); } catch (e) {}
                mainMusicAudio.src = '';
                mainMusicAudio.removeAttribute('src');
            }
            updateMusicBarState(false);
            publishRemoteStateNow();
            if (remoteEventSource) {
                try { remoteEventSource.close(); } catch (e) {}
                remoteEventSource = null;
            }
            try { window.close(); } catch (e) {}
        }
    }

    function initRemoteControlBridge() {
        if (typeof EventSource === 'undefined') return;
        if (/android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')) return;

        try {
            remoteEventSource = new EventSource('/api/remote/events?client=PC-MSI');
            remoteEventSource.onopen = () => {
                publishRemoteStateNow();
            };
            remoteEventSource.addEventListener('command', (ev) => {
                try {
                    const cmd = JSON.parse(ev.data);
                    handleRemoteCommand(cmd);
                } catch (e) {
                    console.warn('[Remote] Error procesando comando SSE:', e);
                }
            });
            if (mainMusicAudio) {
                mainMusicAudio.addEventListener('play', scheduleRemoteStatePublish);
                mainMusicAudio.addEventListener('pause', scheduleRemoteStatePublish);
                mainMusicAudio.addEventListener('volumechange', scheduleRemoteStatePublish);
            }
        } catch (e) {
            console.warn('[Remote] No se pudo inicializar EventSource:', e);
        }
    }

    initChromecastFeature();
    initArtistGalleryFeature();
    initRemoteControlBridge();

});

// Menú móvil ⋮ (delegación de acciones secundarias sin afectar a escritorio)
document.addEventListener('DOMContentLoaded', () => {
    const btnMenu = document.getElementById('btn-mobile-menu');
    const menu = document.getElementById('mobile-tools-menu');
    if (!btnMenu || !menu) return;

    const closeMenu = () => {
        menu.hidden = true;
        btnMenu.setAttribute('aria-expanded', 'false');
    };

    btnMenu.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = menu.hidden;
        menu.hidden = !willOpen;
        btnMenu.setAttribute('aria-expanded', String(willOpen));
    });

    menu.addEventListener('click', (e) => {
        const item = e.target.closest('.mobile-menu-item');
        if (!item) return;
        const action = item.getAttribute('data-mobile-action');
        const targetId = item.getAttribute('data-mobile-click');
        closeMenu();

        if (action === 'toggle-filters') {
            document.body.classList.toggle('mobile-filters-open');
            return;
        }
        if (targetId) {
            const targetBtn = document.getElementById(targetId);
            if (targetBtn) targetBtn.click();
        }
    });

    document.addEventListener('click', (e) => {
        if (!menu.hidden && !e.target.closest('#mobile-menu-wrapper')) {
            closeMenu();
        }
    });
});


    