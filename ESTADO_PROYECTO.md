# Estado del Proyecto: Musica

## 1. Identidad y Entorno Exacto

- **Estado:** Activo (`v2.6.1`)
- **Última actualización:** 2026-12-17
- **Propósito:** Plataforma web de streaming de música local y radios en directo (`https://musicamix.staygandia.es`), con Modo Cine/Karaoke sincronizado, normalización `-14 LUFS` (Web Audio API), Modo Fiesta multi-lista y análisis sónico/cultural con IA (Gemini / Ollama).
- **Stack:** Node.js + Express 5 (`server.js`) + SPA cliente (`index.html`, `public/js/app.js`, `public/css/style.css`) + `bin/ffmpeg.exe` / `bin/yt-dlp.exe` + bases JSON locales (`data/`).
- **Remoto GitHub:** `https://github.com/ebolanca/Musica.git` (rama `main`)
- **Ruta local MSI:** `C:\Users\MSI Roberto\Documents\GitHub\Musica`
- **Ruta exacta OMEN (`ssh omen`):** `/mnt/d/03_Trabajo/Musica`
- **URL operativa:** `https://musicamix.staygandia.es` (proxy inverso Caddy en OMEN)
- **Procesos / Contenedores OMEN:** PM2 `musica` (`/mnt/d/03_Trabajo/Musica/server.js`, online) + Docker auxiliares `videoclip-cache` y `spotdl-sync`.
- **Versionado:** `package.json` sincronizado vía `scripts/sync_version.js`.
- **Credenciales locales (NO versionar):** `.env` (claves Gemini API y configuración local), `cookies.txt` y bases vivas de `data/` en producción OMEN.

## 2. Mapa de Arquitectura (Ficheros Clave)

| Ruta | Responsabilidad |
| :--- | :--- |
| `server.js` | API Express 5: streaming de audio/vídeo, caché, historial consolidado, anti-duplicado `45 s`, puente IA y control remoto SSE `/api/remote/*`. |
| `index.html` | Entrada principal SPA servida por Express. |
| `public/js/app.js` | Reproductor Web Audio (`-14 LUFS`), Modo Cine/Karaoke, Modo Fiesta (`globalSeenIds`), autoarranque URL y cliente remoto SSE. |
| `public/css/style.css` | Estilos visuales, tema y maquetación de la SPA musical. |
| `scripts/sync_version.js` | Sincronización de versión del proyecto (`v2.6.1`). |
| `scripts/enrich_with_gemini.js` | Script de enriquecimiento sónico/cultural por lotes con Gemini API. |
| `data/analyses_db.json` | Base local de análisis sónico/cultural generados por IA. |
| `data/lyrics_db.json` | Base local de letras sincronizadas para Modo Cine/Karaoke. |
| `data/metadata_cache.json` | Caché de metadatos de pistas locales y descargas. |
| `data/radio_airplay_history.json` | Historial diario de reproducción y radios (`Europe/Madrid`). |
| `package.json` | Dependencias Express 5, scripts de arranque (`npm start`) y versión activa. |
| `.gitignore` | Excluye `.env`, `cookies.txt`, `node_modules/` y ficheros temporales. |

## 3. Contratos de Datos y Dependencias Cruzadas

| Colección / Tabla / Endpoint | Dueño de escritura | Quién lo lee | Regla de contrato |
| :--- | :--- | :--- | :--- |
| `data/radio_airplay_history.json`, `data/playback_history.json` | `server.js` | `server.js`, `public/js/app.js` | Control de no repetición diaria en zona `Europe/Madrid` (`playedTodaySet`, `playbackHistoryLoadedPromise`). |
| `data/analyses_db.json`, `data/lyrics_db.json` | `server.js`, `scripts/enrich_with_gemini.js` | `server.js`, `public/js/app.js` | Bases vivas de producción en OMEN; nunca sobrescribirlas con copias locales de MSI. |
| `data/metadata_cache.json` | `server.js` | `server.js`, `public/js/app.js` | Caché local de metadatos; excluida de commits desde MSI. |
| `data/manual_tracks.json` (OMEN) y listas `*_hits.json` | `server.js` (editor UI) | `server.js`, `public/js/app.js` | Fusión estricta de pistas manuales sin resucitar MP3 antiguos eliminados. |
| API Express (`server.js`) registro consolidado | `public/js/app.js` → `server.js` | `server.js` | Marcado consolidado (`playlists[]` / `subPoolKey`) y ventana anti-duplicado de `45 s` en backend. |
| Caddy (`musicamix.staygandia.es`) y `Dashboard_Global` | Infraestructura OMEN | Usuario final | Proxy inverso HTTPS hacia PM2 `musica` y enlace desde `Dashboard_Global`. |
| Puente remoto `/api/remote/*` (`events`, `state`, `status`, `command`) | `server.js`, `public/js/app.js` | Kiosko (`assistant.staygandia.es`, `portatil-omen:8123`, `192.168.1.39:8123`), PC MSI | CORS aislado, fail-closed `X-Remote-Token` (`REMOTE_API_TOKEN` en `~/.secrets/musica.env`), reenvío `cinema`/`cine` y wake-on-demand hacia MSI `Dashboard_Global`. |

## 4. Comandos Operativos Validados

### Validación sintáctica local (solo lectura)
```bash
node --check server.js && node --check public/js/app.js && node --check scripts/sync_version.js
```

### Subida Git selectiva (obligatorio excluir `data/*` local de MSI)
```bash
git status -sb
git add server.js public/ index.html package.json && git commit -m "vX.Y.Z: <resumen>" && git push origin main
```

### Sincronización Git y verificación PM2 en OMEN
```bash
ssh omen "git -C /mnt/d/03_Trabajo/Musica pull --ff-only"
ssh omen "pm2 list | grep -w musica"
ssh omen "pm2 logs musica --lines 30 --nostream"
ssh omen "docker ps --format '{{.Names}} {{.Status}}' | grep -E 'videoclip-cache|spotdl-sync'"
# Solo tras cambios aprobados de código: ssh omen "pm2 restart musica"
```

## 5. Invariantes Críticas (Líneas Rojas)

- **Control de no repetición diaria:** Mantener cálculo en `Europe/Madrid`, `playedTodaySet`, `playbackHistoryLoadedPromise`, deduplicación global `globalSeenIds` en Modo Fiesta multi-lista y ventana anti-duplicado de `45 s`.
- **Fusión segura de pistas manuales:** Conservar la fusión desde `manual_tracks.json` sin resucitar MP3 antiguos eliminados.
- **UX de reproducción:** Mantener limpiador automático de títulos, guardado en editor sin saltar de canción y normalización `-14 LUFS`.
- **Protección de `data/` en producción:** Prohibido hacer `git add .` ciego en MSI que arrastre `data/*.json` locales ni sobrescribir los JSON vivos de OMEN.
- **Cero secretos en Git:** Nunca subir `.env`, `cookies.txt` ni claves Gemini/Ollama.

## 6. Estado Actual y Deuda Técnica Abierta

- [x] `v2.6.1` alineada en MSI/OMEN: `server.js` (`/api/jellyfin/refresh`) lee `DOCKER_API_KEY` y envía `X-Api-Key` al reiniciar `spotdl-sync` en `Dashboard_Global` (logueando HTTP/error u omitiendo si falta); actualizado también `forzar_sync_spotify.bat` local (ignorado en Git por `*.bat`).
- [x] Previas (`v2.6.0`/`v2.5.9`): IP Tailscale OMEN (`100.95.0.24`) y despliegue SSH en `README.md`; puente remoto `/api/remote/*` (CORS aislado, `X-Remote-Token` fail-closed, `cinema`/`cine` en wake MSI, `?auto=play&playlist=...`, `autoplayBlocked`) y desvinculados en Git 3 JSON runtime (`analyses_db.json`, `metadata_cache.json`, `radio_airplay_history.json`).
- [ ] Monitorizar en producción el contador "Control de repetición diaria" durante sesiones prolongadas en Modo Fiesta y aleatorio.
