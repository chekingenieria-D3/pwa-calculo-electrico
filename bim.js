// Integración BIM (Revit <-> TermoVolt) mediante archivos JSON locales
// No modifica la autenticación de Supabase ni el motor de cálculo NOM-001-SEDE-2012.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (x, d = 2) => Number(x).toLocaleString('es-MX', { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtSz = (s) => (/\//.test(s) ? s + ' AWG' : (+s >= 250 ? s + ' kcmil' : s + ' AWG'));

  let bimData = null;      // JSON crudo importado de export_termovolt.json
  let bimRows = [];        // Filas procesadas para vista previa y exportación
  let bimFileName = '';    // Nombre del archivo importado

  const cfg = {
    matF: 'Cu',
    matT: 'Cu',
    aisl: 1,      // 0: 60°C, 1: 75°C, 2: 90°C
    rac: 0,       // 0: PVC, 1: Aluminio, 2: Acero
    vdMax: 3,     // 2, 3, 5 %
    amb: 35,
    minSz: '12',
    cont: true
  };

  function aviso(msg, err) {
    const e = $('toast');
    if (!e) return;
    e.textContent = msg;
    e.className = 'toast' + (err ? ' err' : '');
    e.hidden = false;
    clearTimeout(aviso._t);
    aviso._t = setTimeout(() => { e.hidden = true; }, 3400);
  }

  function getCircuitValues(c) {
    return {
      voltaje: c.voltaje_v ?? c.voltaje,
      cargaVa: c.potencia_aparente_va ?? c.carga_va ?? c.carga_conectada_va,
      longitudM: c.longitud_real_m ?? c.longitud_m ?? c.longitud_trayectoria_m
    };
  }

  function mapCircuitToParams(c) {
    const { voltaje, cargaVa, longitudM } = getCircuitValues(c);
    const fases = Math.max(1, Math.min(3, parseInt(c.fases, 10) || 1));
    const v = Number(voltaje) || (fases === 1 ? 127 : 220);
    let sis = '1F-2H';
    let vff = v;
    let vfn = v;

    if (fases === 1) {
      sis = '1F-2H';
      vfn = v;
      vff = v;
    } else if (fases === 2) {
      sis = '2F-2H';
      vff = v;
      vfn = Math.round(v / 2);
    } else {
      sis = '3F-4H';
      vff = v;
      vfn = Math.round(v / Math.sqrt(3));
    }

    const fp = Math.min(1, Math.max(0.1, Number(c.factor_potencia) || 0.9));
    const va = Number(cargaVa);
    const L = Number(longitudM);

    return {
      sis,
      vff,
      vfn,
      tipoCarga: 'std',
      modo: 'P',
      S: Number.isFinite(va) ? va : 0,
      unit: 'VA',
      hp: 0,
      corr: 0,
      iPlaca: 0,
      vfdIn: '3F',
      protVfd: 1.25,
      cont: cfg.cont,
      L: Number.isFinite(L) ? L : 0,
      amb: cfg.amb,
      aisl: cfg.aisl,
      term: 'auto',
      rac: cfg.rac,
      vdMax: cfg.vdMax,
      matF: cfg.matF,
      matN: cfg.matF,
      matT: cfg.matT,
      minSz: cfg.minSz,
      nPar: 0,
      nCirc: 1,
      noLin: false,
      bare: false,
      c90: 0,
      c45: 0,
      nReg: 0,
      lraMult: 6,
      lraCustom: false,
      lraA: 300,
      protMotor: 2.5,
      fp,
      eff: 0.90
    };
  }

  function evaluarAuditoria(c, r) {
    if (!r || r.error) {
      return {
        estado: 'ERROR',
        clase: 'bad',
        detalle: (r && r.error) ? r.error : 'Error desconocido en el cálculo.'
      };
    }

    const dActual = Number(c.diametro_actual_mm) || 0;
    const dReq = r.tubo[0];
    const notas = [];

    if (dActual > 0 && dReq > dActual) {
      return {
        estado: 'SUBDIMENSIONADO',
        clase: 'bad',
        detalle: `Conduit actual ${dActual} mm < requerido ${dReq} mm`
      };
    }

    if (c.vinculado === false) {
      if (dActual > 0) notas.push(`Conduit actual ${dActual} mm OK (req. ${dReq} mm)`);
      notas.push('Circuito sin vincular en Revit');
      return {
        estado: 'SIN VINCULAR',
        clase: 'warn',
        detalle: notas.join(' · ')
      };
    }

    if (r.nPar > 1) notas.push(`${r.nPar} conductores por fase en paralelo`);
    if (r.fin && r.fin.art240) notas.push('ITM > ampacidad corregida (Art. 240-4b)');
    if (r.fin && r.fin.tHotspot > r.tMaxAisl - 5) notas.push('Temperatura cercana al límite de aislamiento');

    if (notas.length > 0) {
      return {
        estado: 'REVISAR',
        clase: 'warn',
        detalle: notas.join(' · ')
      };
    }

    return {
      estado: 'OK',
      clase: 'ok',
      detalle: dActual > 0 ? `Conduit actual ${dActual} mm OK (req. ${dReq} mm)` : `Cumple NOM-001-SEDE-2012`
    };
  }

  function procesarDatos() {
    bimRows = [];
    if (!bimData || !Array.isArray(bimData.tableros)) return;
    if (typeof window.calcular !== 'function') {
      aviso('Motor de cálculo no disponible.', true);
      return;
    }

    bimData.tableros.forEach((tab) => {
      const tabNombre = tab.nombre || String(tab.tablero_id || 'Tablero');
      const circuitos = Array.isArray(tab.circuitos) ? tab.circuitos : [];
      circuitos.forEach((c) => {
        const p = mapCircuitToParams(c);
        const r = window.calcular(p);
        const aud = evaluarAuditoria(c, r);
        bimRows.push({
          tablero_id: tab.tablero_id,
          tablero: tabNombre,
          circuito: c,
          params: p,
          res: r,
          auditoria: aud
        });
      });
    });
  }

  function validarExportJson(obj) {
    if (!obj || typeof obj !== 'object') return 'El archivo JSON no contiene un objeto válido.';
    if (!Array.isArray(obj.tableros)) return 'Falta el arreglo "tableros" en el JSON.';
    return null;
  }

  function leerArchivo(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || ''));
        const err = validarExportJson(parsed);
        if (err) {
          aviso(err, true);
          return;
        }
        bimData = parsed;
        bimFileName = file.name || 'export_termovolt.json';
        procesarDatos();
        render();
        aviso(`Importados ${bimRows.length} circuito(s) de ${bimData.proyecto || 'Revit'}.`);
      } catch (e) {
        aviso('Archivo JSON inválido: ' + (e.message || 'error de lectura'), true);
      }
    };
    reader.onerror = () => aviso('No se pudo leer el archivo seleccionado.', true);
    reader.readAsText(file, 'utf-8');
  }

  function mapEstadoAuditoriaJson(estado) {
    if (estado === 'OK') return 'OK';
    if (estado === 'ERROR') return 'ERROR';
    return 'ADVERTENCIA';
  }

  function construirImportRevitJson() {
    if (!bimData) return null;
    procesarDatos();

    const rowMap = new Map();
    bimRows.forEach((row) => {
      rowMap.set(row.circuito, row);
    });

    const resultadosOut = [];

    const tablerosOut = (bimData.tableros || []).map((tab) => {
      const circuitosOut = (tab.circuitos || []).map((c) => {
        const row = rowMap.get(c);
        const r = row ? row.res : null;
        const aud = row ? row.auditoria : { estado: 'ERROR', detalle: 'No procesado' };
        const estadoJson = mapEstadoAuditoriaJson(aud.estado);
        const msgError = estadoJson === 'OK' ? '' : (aud.detalle || '');

        let item;
        if (!r || r.error) {
          item = {
            tablero_id: tab.tablero_id ?? null,
            tablero: tab.nombre || '',
            circuito_id: c.circuito_id ?? null,
            clave: c.clave || '',
            numero_circuito: c.numero_circuito || '',
            descripcion: c.descripcion || '',
            conduits_ids: Array.isArray(c.conduits_ids) ? c.conduits_ids : [],
            diametro_actual_mm: c.diametro_actual_mm ?? null,
            vinculado: Boolean(c.vinculado),
            calculado: false,
            calibre_fase: null,
            calibre_neutro: null,
            calibre_tierra: null,
            conductores_por_fase: null,
            material: cfg.matF,
            interruptor_amp: null,
            polos: null,
            caida_tension_pct: null,
            conduit_diametro_sugerido_mm: null,
            ocupacion_conduit_pct: null,
            corriente_nominal_a: null,
            corriente_diseno_a: null,
            estado_auditoria: estadoJson,
            mensaje_error: msgError,
            advertencias: []
          };
        } else {
          const pref = r.nPar > 1 ? `${r.nPar}× ` : '';
          item = {
            tablero_id: tab.tablero_id ?? null,
            tablero: tab.nombre || '',
            circuito_id: c.circuito_id ?? null,
            clave: c.clave || '',
            numero_circuito: c.numero_circuito || '',
            descripcion: c.descripcion || '',
            conduits_ids: Array.isArray(c.conduits_ids) ? c.conduits_ids : [],
            diametro_actual_mm: c.diametro_actual_mm ?? null,
            vinculado: Boolean(c.vinculado),
            calculado: true,
            calibre_fase: pref + fmtSz(r.sF),
            calibre_neutro: r.neu ? (pref + fmtSz(r.neu.size)) : null,
            calibre_tierra: fmtSz(r.gSize),
            conductores_por_fase: r.nPar,
            material: cfg.matF,
            interruptor_amp: r.itm,
            polos: r.polos,
            caida_tension_pct: Number(r.fin.e.toFixed(2)),
            conduit_diametro_sugerido_mm: r.tubo[0],
            ocupacion_conduit_pct: Number(r.ocup.toFixed(1)),
            corriente_nominal_a: Number(r.I.toFixed(2)),
            corriente_diseno_a: Number(r.Idis.toFixed(2)),
            estado_auditoria: estadoJson,
            mensaje_error: msgError,
            advertencias: r.warns || []
          };
        }

        resultadosOut.push(item);
        return item;
      });

      return {
        tablero_id: tab.tablero_id ?? null,
        nombre: tab.nombre || '',
        circuitos: circuitosOut
      };
    });

    return {
      proyecto: bimData.proyecto || '',
      fecha_exportacion: bimData.fecha_exportacion || null,
      fecha_calculo: new Date().toISOString(),
      norma: 'NOM-001-SEDE-2012',
      parametros_defecto: {
        material: cfg.matF,
        aislamiento_c: [60, 75, 90][cfg.aisl],
        canalizacion: ['PVC', 'Aluminio', 'Acero'][cfg.rac],
        caida_max_pct: cfg.vdMax,
        temperatura_ambiente_c: cfg.amb,
        calibre_minimo: cfg.minSz,
        carga_continua_125: cfg.cont
      },
      resultados: resultadosOut,
      tableros: tablerosOut
    };
  }

  function descargarImportRevit() {
    if (!bimData) {
      aviso('Primero importa un archivo export_termovolt.json.', true);
      return;
    }
    const payload = construirImportRevitJson();
    const jsonStr = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'import_revit.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
    aviso('Archivo import_revit.json descargado.');
  }

  function render() {
    const v = $('vBim');
    if (!v) return;

    const totalCirc = bimRows.length;
    const totalTab = bimData && Array.isArray(bimData.tableros) ? bimData.tableros.length : 0;
    const vinculados = bimRows.filter((x) => x.circuito.vinculado).length;
    const okCount = bimRows.filter((x) => x.auditoria.estado === 'OK').length;
    const warnCount = bimRows.filter((x) => x.auditoria.clase === 'warn').length;
    const errCount = bimRows.filter((x) => x.auditoria.clase === 'bad').length;

    let html = `
      <div class="card">
        <div class="top">
          <div>
            <h2>Integración Revit (JSON)</h2>
            <p class="meta">Intercambio local BIM Revit ↔ TermoVolt mediante Dynamo y archivos JSON (NOM-001-SEDE-2012).</p>
          </div>
        </div>
        <input type="file" id="bimFile" accept=".json,application/json" hidden>
        <div class="btns">
          <button type="button" id="bimImportBtn">Importar export_termovolt.json</button>
          <button type="button" class="main" id="bimExportBtn" ${bimData ? '' : 'disabled'}>Descargar import_revit.json</button>
        </div>
        <details>
          <summary>Parámetros de cálculo por defecto</summary>
          <div class="det">
            <div class="grid">
              <label><span>Material conductores</span>
                <select id="bimMat">
                  <option value="Cu" ${cfg.matF === 'Cu' ? 'selected' : ''}>Cobre (Cu)</option>
                  <option value="Al" ${cfg.matF === 'Al' ? 'selected' : ''}>Aluminio (Al)</option>
                </select>
              </label>
              <label><span>Aislamiento</span>
                <select id="bimAisl">
                  <option value="0" ${cfg.aisl === 0 ? 'selected' : ''}>60 °C (TW)</option>
                  <option value="1" ${cfg.aisl === 1 ? 'selected' : ''}>75 °C (THW)</option>
                  <option value="2" ${cfg.aisl === 2 ? 'selected' : ''}>90 °C (THHN)</option>
                </select>
              </label>
              <label><span>Canalización</span>
                <select id="bimRac">
                  <option value="0" ${cfg.rac === 0 ? 'selected' : ''}>PVC</option>
                  <option value="1" ${cfg.rac === 1 ? 'selected' : ''}>Aluminio</option>
                  <option value="2" ${cfg.rac === 2 ? 'selected' : ''}>Acero</option>
                </select>
              </label>
              <label><span>Caída de tensión máx.</span>
                <select id="bimVd">
                  <option value="2" ${cfg.vdMax === 2 ? 'selected' : ''}>2 %</option>
                  <option value="3" ${cfg.vdMax === 3 ? 'selected' : ''}>3 %</option>
                  <option value="5" ${cfg.vdMax === 5 ? 'selected' : ''}>5 %</option>
                </select>
              </label>
              <label><span>Temp. ambiente (°C)</span>
                <input id="bimAmb" type="number" min="-10" max="80" step="1" value="${cfg.amb}">
              </label>
              <label><span>Calibre mínimo</span>
                <select id="bimMinSz">
                  ${['14', '12', '10', '8', '6'].map((s) => `<option value="${s}" ${cfg.minSz === s ? 'selected' : ''}>${s} AWG</option>`).join('')}
                </select>
              </label>
              <label class="chk full">
                <input type="checkbox" id="bimCont" ${cfg.cont ? 'checked' : ''}>
                <span style="margin:0;color:var(--tx)">Carga continua (125 %)</span>
              </label>
            </div>
          </div>
        </details>
      </div>
    `;

    if (bimData) {
      html += `
        <div class="card">
          <div class="top">
            <div>
              <b>Proyecto: ${esc(bimData.proyecto || 'Sin nombre')}</b>
              <div class="meta">Archivo: ${esc(bimFileName)}${bimData.fecha_exportacion ? ' · Exportado: ' + esc(bimData.fecha_exportacion) : ''}</div>
            </div>
          </div>
          <div class="bim-stats">
            <div class="bim-stat"><span>Tableros / Circuitos</span><b>${totalTab} / ${totalCirc}</b></div>
            <div class="bim-stat"><span>Vinculados en Revit</span><b>${vinculados} / ${totalCirc}</b></div>
            <div class="bim-stat"><span>Auditoría OK</span><b class="ok">${okCount}</b></div>
            <div class="bim-stat"><span>Revisar / Error</span><b class="${errCount ? 'bad' : (warnCount ? 'warn' : '')}">${warnCount} / ${errCount}</b></div>
          </div>
          <div class="tw">
            <table class="cuadro">
              <thead>
                <tr>
                  <th>Tablero</th>
                  <th>Circuito</th>
                  <th>Descripción</th>
                  <th>Voltaje</th>
                  <th>Fases</th>
                  <th>Carga VA</th>
                  <th>Longitud real (m)</th>
                  <th>Vinculación</th>
                  <th>Calibre Fase / Neutro / Tierra</th>
                  <th>Interruptor</th>
                  <th>% Caída</th>
                  <th>Conduit (mm)</th>
                  <th>Estado de Auditoría</th>
                </tr>
              </thead>
              <tbody>
                ${bimRows.map((row) => {
                  const c = row.circuito;
                  const { voltaje, cargaVa, longitudM } = getCircuitValues(c);
                  const r = row.res;
                  const aud = row.auditoria;
                  const vincBadge = c.vinculado
                    ? '<span class="badge ok">Vinculado</span>'
                    : '<span class="badge warn">Sin vincular</span>';

                  let calibres = '—';
                  let itmTxt = '—';
                  let vdTxt = '—';
                  let condTxt = '—';

                  if (r && !r.error) {
                    const pref = r.nPar > 1 ? `${r.nPar}× ` : '';
                    const fStr = pref + fmtSz(r.sF);
                    const nStr = r.neu ? (pref + fmtSz(r.neu.size)) : 'N/A';
                    const gStr = fmtSz(r.gSize);
                    calibres = `${esc(fStr)} / ${esc(nStr)} / ${esc(gStr)} ${esc(cfg.matF)}`;
                    itmTxt = `${r.itm} A (${r.polos}P)`;
                    vdTxt = `${fmt(r.fin.e, 2)} %`;
                    const dAct = Number(c.diametro_actual_mm) || 0;
                    condTxt = dAct > 0 ? `${r.tubo[0]} mm (act. ${dAct})` : `${r.tubo[0]} mm`;
                  }

                  return `
                    <tr>
                      <td class="l"><b>${esc(row.tablero)}</b></td>
                      <td>${esc(c.clave || c.numero_circuito || '—')}</td>
                      <td class="l">${esc(c.descripcion || '—')}</td>
                      <td>${voltaje != null ? esc(voltaje) + ' V' : '—'}</td>
                      <td>${c.fases != null ? esc(c.fases) + 'F' : '—'}</td>
                      <td>${cargaVa != null ? fmt(cargaVa, 0) : '—'}</td>
                      <td>${longitudM != null ? fmt(longitudM, 2) : '—'}</td>
                      <td>${vincBadge}</td>
                      <td class="l">${calibres}</td>
                      <td>${itmTxt}</td>
                      <td>${vdTxt}</td>
                      <td>${condTxt}</td>
                      <td class="l" title="${esc(aud.detalle)}">
                        <span class="badge ${aud.clase}">${esc(aud.estado)}</span>
                        <div class="meta" style="margin-top:2px;font-size:.72rem">${esc(aud.detalle)}</div>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else {
      html += `
        <div class="card">
          <p class="meta" style="margin:0">Importa un archivo <code>export_termovolt.json</code> generado desde Dynamo en Revit para calcular calibres, protecciones, caída de tensión y tubería conduit, y auditar los resultados antes de descargar <code>import_revit.json</code>.</p>
        </div>
      `;
    }

    v.innerHTML = html;
  }

  function init() {
    const v = $('vBim');
    if (!v) return;

    v.addEventListener('click', (e) => {
      if (e.target.id === 'bimImportBtn') {
        const inp = $('bimFile');
        if (inp) {
          inp.value = '';
          inp.click();
        }
      } else if (e.target.id === 'bimExportBtn') {
        descargarImportRevit();
      }
    });

    v.addEventListener('change', (e) => {
      const el = e.target;
      if (el.id === 'bimFile' && el.files && el.files[0]) {
        leerArchivo(el.files[0]);
        return;
      }
      if (el.id === 'bimMat') { cfg.matF = el.value; cfg.matT = el.value; }
      else if (el.id === 'bimAisl') cfg.aisl = parseInt(el.value, 10);
      else if (el.id === 'bimRac') cfg.rac = parseInt(el.value, 10);
      else if (el.id === 'bimVd') cfg.vdMax = parseFloat(el.value);
      else if (el.id === 'bimAmb') cfg.amb = parseInt(el.value, 10) || 35;
      else if (el.id === 'bimMinSz') cfg.minSz = el.value;
      else if (el.id === 'bimCont') cfg.cont = el.checked;
      else return;

      if (bimData) {
        procesarDatos();
        render();
      }
    });
  }

  window.BimRevit = { pintar: render };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
