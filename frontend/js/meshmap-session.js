/**
 * Meshmap (== Nodographer frontend) session persistence.
 * Keeps tileserver (base layer), pan/zoom, and overlay toggles for the
 * browser tab session via sessionStorage. Cleared when the tab is closed.
 */
(function (window) {
  var STORAGE_KEY = 'meshmap.session.v1';

  // Identifies the current tile-server configuration (layer names + URLs +
  // default). Saved view/layer state is tagged with it, so state saved under a
  // different tileset or config (e.g. a bookmark/tab from before the server's
  // tile layers were replaced) is ignored instead of being restored.
  var configSig = null;
  var reloadGuardTripped = false;

  function hashString(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) {
      h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(36);
  }

  function computeConfigSig(mapInfo) {
    try {
      var servers = (mapInfo && mapInfo.mapTileServers) || {};
      var parts = Object.keys(servers).sort().map(function (k) {
        var v = servers[k];
        // String URLs stay as-is; object entries (url/maxZoom/…) need stable JSON.
        return k + '=' + (typeof v === 'string' ? v : JSON.stringify(v));
      });
      parts.push('default=' + String((mapInfo && mapInfo.defaultTileServer) || ''));
      parts.push('maxZoom=' + String((mapInfo && mapInfo.maxZoom) != null ? mapInfo.maxZoom : ''));
      return hashString(parts.join('|'));
    } catch (e) {
      return null;
    }
  }

  function isStale(s) {
    return !!(s && configSig && s.cfg !== configSig);
  }

  function readSession() {
    try {
      var raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch (e) {
      console.warn('meshmap session read failed', e);
      return null;
    }
  }

  function writeSession(patch) {
    try {
      var cur = readSession() || {};
      Object.keys(patch).forEach(function (k) {
        cur[k] = patch[k];
      });
      cur.updatedAt = Date.now();
      if (configSig) cur.cfg = configSig;
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(cur));
    } catch (e) {
      console.warn('meshmap session write failed', e);
    }
  }

  function hasUrlHashView() {
    var h = window.location.hash || '';
    if (h.charAt(0) === '#') h = h.substr(1);
    var args = h.split('/');
    if (args.length !== 3) return false;
    return !(
      isNaN(parseInt(args[0], 10)) ||
      isNaN(parseFloat(args[1])) ||
      isNaN(parseFloat(args[2]))
    );
  }

  function resolveBaseLayerName(tileOrder, configuredDefault) {
    var s = readSession();
    if (isStale(s)) s = null;
    if (!reloadGuardTripped && s && s.baseLayer && tileOrder.indexOf(s.baseLayer) !== -1) {
      return s.baseLayer;
    }
    if (configuredDefault && tileOrder.indexOf(configuredDefault) !== -1) {
      return configuredDefault;
    }
    return tileOrder.length ? tileOrder[0] : null;
  }

  function validCenter(c) {
    return (
      Array.isArray(c) &&
      c.length === 2 &&
      isFinite(c[0]) &&
      isFinite(c[1]) &&
      Math.abs(Number(c[0])) <= 85.06 &&
      Math.abs(Number(c[1])) <= 540
    );
  }

  function validZoom(z) {
    return typeof z === 'number' && isFinite(z) && z >= 0;
  }

  // Parse and validate a "#zoom/lat/lon" hash. Returns null when absent or invalid.
  function parseHashView() {
    var h = window.location.hash || '';
    if (h.charAt(0) === '#') h = h.substr(1);
    var args = h.split('/');
    if (args.length !== 3) return null;
    var z = parseFloat(args[0]);
    var lat = parseFloat(args[1]);
    var lon = parseFloat(args[2]);
    if (!validZoom(z) || !validCenter([lat, lon])) return null;
    return { zoom: z, center: [lat, lon] };
  }

  function replaceHash(newHash) {
    try {
      if (window.history && history.replaceState) {
        history.replaceState(null, '', window.location.pathname + window.location.search + newHash);
      }
    } catch (e) {}
  }

  function resolveInitialView(mapInfo) {
    var configuredCenter = mapInfo.mapCenterCoords;
    var configuredZoom = mapInfo.mapInitialZoom;
    var s = readSession();
    if (isStale(s)) s = null;

    // An invalid hash (bad numbers, impossible lat/lon) is dropped so it
    // cannot put the map in an undefined state.
    if (window.location.hash && window.location.hash !== '#' && !parseHashView()) {
      var raw = window.location.hash.substr(1).split('/');
      if (raw.length === 3) replaceHash('');
    }

    // Shareable URL hash wins when present
    if (hasUrlHashView()) {
      return { center: configuredCenter, zoom: configuredZoom, source: 'hash' };
    }
    if (s && validCenter(s.center) && validZoom(s.zoom)) {
      return { center: s.center, zoom: s.zoom, source: 'session' };
    }
    return {
      center: configuredCenter,
      zoom: configuredZoom,
      source: 'config',
    };
  }

  // Clamp the current view to the map's zoom range and valid coordinates.
  // Returns true when something was changed.
  function clampView(map, mapInfo) {
    if (!map) return false;
    var changed = false;
    try {
      var z = map.getZoom();
      var minZ = map.getMinZoom();
      var maxZ = map.getMaxZoom();
      var c = map.getCenter();
      var center = [c.lat, c.lng];
      var badCenter = !validCenter(center) || !isFinite(c.lat) || Math.abs(c.lng) > 180;
      if (badCenter) {
        var fallback = validCenter(mapInfo && mapInfo.mapCenterCoords) ? mapInfo.mapCenterCoords : [0, 0];
        var fz = validZoom(mapInfo && mapInfo.mapInitialZoom) ? mapInfo.mapInitialZoom : minZ;
        map.setView(fallback, Math.max(minZ, Math.min(maxZ, fz)), { animate: false });
        return true;
      }
      if (!isFinite(z) || z > maxZ || z < minZ) {
        var nz = !isFinite(z) ? minZ : Math.max(minZ, Math.min(maxZ, z));
        map.setZoom(nz, { animate: false });
        changed = true;
      }
      // Wrap longitude back into [-180, 180]
      if (Math.abs(c.lng) > 180) {
        map.setView([c.lat, L.Util.wrapNum(c.lng, [-180, 180], true)], map.getZoom(), { animate: false });
        changed = true;
      }
    } catch (e) {}
    return changed;
  }

  // Call once mapInfo (tile config) is known, before restoring state.
  function applyConfig(mapInfo) {
    configSig = computeConfigSig(mapInfo);
    var s = readSession();
    if (isStale(s)) {
      try {
        sessionStorage.removeItem(STORAGE_KEY);
      } catch (e) {}
      console.info('meshmap: tile configuration changed; ignoring saved view/layer from the previous configuration');
    }
    checkReloadLoop();
  }

  // Reload-loop guard: if this page loads many times within a few seconds
  // (whatever the cause), drop the saved view and the URL hash once and stop
  // restoring them, so the next load starts from the configured default view.
  var LOOP_KEY = 'meshmap.loadTimes.v1';
  function checkReloadLoop() {
    try {
      var now = Date.now();
      var times = [];
      try { times = JSON.parse(sessionStorage.getItem(LOOP_KEY) || '[]'); } catch (e) { times = []; }
      if (!Array.isArray(times)) times = [];
      times = times.filter(function (t) { return typeof t === 'number' && now - t < 10000; });
      times.push(now);
      sessionStorage.setItem(LOOP_KEY, JSON.stringify(times));
      if (times.length >= 4) {
        reloadGuardTripped = true;
        sessionStorage.removeItem(STORAGE_KEY);
        sessionStorage.setItem(LOOP_KEY, '[]');
        if (window.location.hash) replaceHash('');
        console.warn('meshmap: repeated reloads detected; reset saved view and URL hash to the configured defaults');
      }
    } catch (e) {}
  }

  function bindMapSession(map, baseLayers, overlayNameByLayer) {
    if (!map) return;

    map.on('baselayerchange', function (e) {
      if (e && e.name) {
        writeSession({ baseLayer: e.name });
      }
    });

    var saveView = function () {
      var c = map.getCenter();
      writeSession({
        center: [c.lat, c.lng],
        zoom: map.getZoom(),
      });
    };
    map.on('moveend', saveView);
    map.on('zoomend', saveView);
    saveView();

    function overlayKey(e) {
      if (!e) return null;
      if (e.name) return e.name;
      if (overlayNameByLayer && e.layer && overlayNameByLayer.has(e.layer)) {
        return overlayNameByLayer.get(e.layer);
      }
      return null;
    }

    function listVisibleOverlayNames() {
      var list = [];
      if (!overlayNameByLayer) return list;
      overlayNameByLayer.forEach(function (n, layer) {
        if (map.hasLayer(layer)) list.push(n);
      });
      return list;
    }

    map.on('overlayadd', function (e) {
      var name = overlayKey(e);
      if (!name) return;
      var s = readSession() || {};
      // First overlay event: seed from layers already on the map (defaults
      // from map init never fire overlayadd, so without this the session
      // would only remember toggled layers like Radio Coverage).
      var list = Array.isArray(s.overlays)
        ? s.overlays.slice()
        : listVisibleOverlayNames();
      if (list.indexOf(name) === -1) list.push(name);
      writeSession({ overlays: list });
    });

    map.on('overlayremove', function (e) {
      var name = overlayKey(e);
      if (!name) return;
      var s = readSession() || {};
      var list;
      if (!Array.isArray(s.overlays)) {
        list = listVisibleOverlayNames();
      } else {
        list = s.overlays.filter(function (n) {
          return n !== name;
        });
      }
      writeSession({ overlays: list });
    });
  }

  function restoreOverlays(map, overlayLayers) {
    var s = readSession();
    if (isStale(s)) return;
    if (!s || !Array.isArray(s.overlays) || !overlayLayers) return;

    var wanted = {};
    s.overlays.forEach(function (n) {
      wanted[n] = true;
    });

    // Older sessions could list only toggled overlays (e.g. Radio Coverage)
    // because map-init defaults never fired overlayadd. If no Station overlay
    // is in the saved list, keep whatever station layers are already on.
    var stationNames = [];
    var stationWanted = false;
    Object.keys(overlayLayers).forEach(function (name) {
      var plain = String(name).replace(/<[^>]*>/g, '');
      if (/2\.4GHz|3\.4GHz|5\.8GHz|900MHz|No RF|SuperNode/i.test(plain)) {
        stationNames.push(name);
        if (wanted[name]) stationWanted = true;
      }
    });
    if (!stationWanted) {
      stationNames.forEach(function (name) {
        if (map.hasLayer(overlayLayers[name])) wanted[name] = true;
      });
    }

    Object.keys(overlayLayers).forEach(function (name) {
      var layer = overlayLayers[name];
      if (!layer) return;
      var shouldBeOn = !!wanted[name];
      var isOn = map.hasLayer(layer);
      if (shouldBeOn && !isOn) map.addLayer(layer);
      if (!shouldBeOn && isOn) map.removeLayer(layer);
    });
  }

  window.MeshmapSession = {
    read: readSession,
    write: writeSession,
    resolveBaseLayerName: resolveBaseLayerName,
    resolveInitialView: function (mapInfo) {
      if (reloadGuardTripped) {
        return { center: mapInfo.mapCenterCoords, zoom: mapInfo.mapInitialZoom, source: 'config' };
      }
      return resolveInitialView(mapInfo);
    },
    hasUrlHashView: hasUrlHashView,
    applyConfig: applyConfig,
    clampView: clampView,
    parseHashView: parseHashView,
    bindMapSession: bindMapSession,
    restoreOverlays: restoreOverlays,
    STORAGE_KEY: STORAGE_KEY,
  };
})(window);
