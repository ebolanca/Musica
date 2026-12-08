# Estado del Proyecto: Musica
> Última actualización: 2026-12-08 13:30 | Versión: v2.5.6 | Rama: main

## 1. Resumen y Arquitectura (Estable)
- **Propósito:** Plataforma web de streaming de música local y radios en directo (`musicamix.staygandia.es`), con Modo Cine/Karaoke sincronizado, normalización `-14 LUFS` (Web Audio API) y análisis sónico/cultural con IA (Gemini / Ollama).
- **Stack / Despliegue:** Node.js + Express 5 (`server.js`) + SPA (`public/js/app.js`, `public/css/style.css`, `index.html`) + `bin/ffmpeg.exe` y `bin/yt-dlp.exe` + bases JSON locales (`data/`). Corre en **OMEN** (`musicamix.staygandia.es`) y local en MSI (`npm start`).
- **Puntos clave:**
  - `server.js` (API Express, streaming, caché, descarga limpia y puente IA).
  - `data/` (`analyses_db.json`, `lyrics_db.json`, `metadata_cache.json`, `radio_airplay_history.json`, listas `*_hits.json`).
  - `scripts/sync_version.js` y `scripts/enrich_with_gemini.js`.

## 2. Decisiones Técnicas Vigentes
- 2026-11-25 (`v2.5.0`): Dominio y migración a `musicamix.staygandia.es`.
- 2026-11-28 (`v2.5.1`–`v2.5.2`): Limpiador automático de títulos (sufijos/duplicados) y guardado en editor sin saltar de canción.
- 2026-12-03 (`v2.5.4`–`v2.5.5`): Soporte de canciones manuales (YouTube/MP3) + historial diario en Estadísticas; fusión estricta desde `manual_tracks.json` sin resucitar MP3 antiguos.
- 2026-12-08: Control estricto de no repetición diaria (`Europe/Madrid`) + deduplicación global en Modo Fiesta multi-lista + marcado consolidado (`playlists[]`) y ventana anti-duplicado de 45 s en backend.

## 3. Estado Actual (Prod / Local)
- **Funcionando:** `v2.5.6` en `main...origin/main` y sincronizada en OMEN (`musicamix.staygandia.es`) con control estricto de no repetición diaria, deduplicación global en Modo Fiesta y marcado consolidado en backend.
- **Errores conocidos / Deuda:** Hay 3 archivos de datos locales modificados en disco en MSI (`data/analyses_db.json`, `data/metadata_cache.json`, `data/radio_airplay_history.json`) excluidos deliberadamente del commit.

## 4. Próximos Pasos (Pendiente)
- [ ] Monitorizar en producción el contador "Control de repetición diaria" durante las próximas sesiones en Modo Fiesta y aleatorio.
- [ ] Decidir si descartar o sincronizar los 3 JSON locales en `data/` de MSI.

## 5. Última Sesión (Contexto de Reanudación)
- **Hecho:**
  - Auditoría, corrección y validación de integración HTTP real (`v2.5.6`) del control de repeticiones en `server.js` y `public/js/app.js` (registro consolidado de `subPoolKey`, deduplicación global `globalSeenIds`, bloqueo `playedTodaySet`, sincronización `playbackHistoryLoadedPromise`, filtrado en `handleCardPlayClick`, `safeStorage.removeItem` y anti-duplicado 45 s en backend).
  - Subida selectiva a `main` (sin `data/*`) y despliegue verificado en OMEN.
- **Punto exacto donde se dejó:** Rama `main` en `v2.5.6` desplegada y operativa en OMEN; `data/*` local de MSI sin commitear.
