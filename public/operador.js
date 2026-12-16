"use strict";

// Terminal del operador de mantenimiento:
//   /operador-mantenimiento                 codigo de atencion
//   /operador-mantenimiento/atender/<id>    registro tecnico + evidencias + espera externa + cierre
//   /operador-mantenimiento/cierre/<id>     paro cerrado (sin codigo de cierre, MES mig 090)
//
// Toda regla de negocio (estados, permisos, tiempos, evidencia obligatoria,
// limite de fotos) la decide el servidor / KOIDE MES. Esta pantalla solo
// presenta lo que devuelve la API y repite las validaciones que ya existian
// para dar mensajes inmediatos.
(function () {
  const $ = (id) => document.getElementById(id);
  const BASE = "/operador-mantenimiento";
  const MAX_FOTO = 5 * 1024 * 1024;
  let consulta = null; // ultima consulta de reporte
  let atencion = null; // atencion en pantalla
  let recibidaEn = 0; // momento en que llego `atencion` (para el reloj en pantalla)
  let categorias = null; // catalogo de categorias de falla (KOIDE MES)
  let formDe = null; // id de la atencion cuyo borrador esta en el formulario
  let motivoEspera = ""; // motivo elegido en los chips de espera externa
  let pendientes = { antes: null, despues: null }; // fotos que viajan con el cierre (solo si ya no se pueden subir antes)
  let fotoSel = null; // { tipo, file, url } en el dialogo de agregar fotografia
  const EN_CURSO = ["EN_ATENCION", "EN_ESPERA_EXTERNA"];

  const ESTADOS = {
    DECLARADO: ["Sin atender", "gris"],
    EN_ATENCION: ["Atención en curso", "azul"],
    EN_ESPERA_EXTERNA: ["En espera externa", "ambar"],
    PENDIENTE_CIERRE: ["Pendiente de cierre", "ambar"],
    FINALIZADA: ["Atención terminada", "verde"],
    CERRADO: ["Finalizado", "verde"],
    ANULADO: ["Anulado", "rojo"],
  };
  function pill(el, estado) {
    const [txt, cls] = ESTADOS[estado] || [estado || "—", "gris"];
    el.textContent = txt;
    el.className = `op-pill ${cls}`;
  }

  const icon = (name, cls = "ic") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      location.replace("/login");
      throw new Error("Sesión expirada");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
    return data;
  }

  // Igual que api(), con progreso de envio (para fotografias). Mismo endpoint y cuerpo.
  function apiProgreso(method, url, body, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onerror = () => reject(new Error("Sin conexión con el servidor"));
      xhr.onload = () => {
        if (xhr.status === 401) {
          location.replace("/login");
          return reject(new Error("Sesión expirada"));
        }
        let data = {};
        try {
          data = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status < 200 || xhr.status >= 300) return reject(Object.assign(new Error(data.error || `Error ${xhr.status}`), { status: xhr.status }));
        resolve(data);
      };
      xhr.send(JSON.stringify(body));
    });
  }

  function error(msg) {
    $("op-error-txt").textContent = msg || "";
    $("op-error").hidden = !msg;
  }
  let avisoT = null;
  function aviso(msg) {
    $("op-aviso-txt").textContent = msg;
    $("op-aviso").hidden = false;
    clearTimeout(avisoT);
    avisoT = setTimeout(() => ($("op-aviso").hidden = true), 2600);
  }

  // <dialog>: Safari >= 15.4, Chrome >= 37. En navegadores sin soporte se
  // abre igual (atributo open + estilo de respaldo) para no bloquear el flujo.
  const DIALOGO = typeof HTMLDialogElement === "function" && "showModal" in HTMLDialogElement.prototype;
  function abrirDlg(d, modal = true) {
    if (DIALOGO) modal ? d.showModal() : d.show();
    else d.setAttribute("open", "");
    d.classList.toggle("sin-soporte", !DIALOGO);
  }
  function cerrarDlg(d) {
    if (DIALOGO) d.close();
    else d.removeAttribute("open");
  }
  // Tablet / telefono: se ofrece camara y galeria por separado.
  const TACTIL = window.matchMedia ? window.matchMedia("(pointer: coarse)").matches : "ontouchstart" in window;
  $("op-error-x").addEventListener("click", () => error(""));

  function fecha(iso) {
    if (!iso) return "—";
    return new Date(iso).toLocaleString("es-MX", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  function hora(iso) {
    if (!iso) return "—";
    return new Date(iso).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
  }

  function dl(el, pares) {
    el.innerHTML = "";
    for (const [k, v] of pares) {
      const div = document.createElement("div");
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v == null || v === "" ? "—" : String(v);
      div.append(dt, dd);
      el.append(div);
    }
  }

  function maquinaTxt(r) {
    return [r.maquina, r.maquinaNombre].filter(Boolean).join(" · ");
  }

  function datosReporte(r) {
    return [
      ["Código de atención", r.codigo],
      ["Máquina", maquinaTxt(r)],
      ["Línea", r.linea],
      ["Proceso", r.proceso],
      ["Fecha / turno", [r.fecha, r.turno, r.grupo && `Grupo ${r.grupo}`].filter(Boolean).join(" · ")],
      ["Inicio del paro", fecha(r.inicio)],
      ["Nota del operador", r.descripcion],
      ["Reportó", r.reportadoPor],
    ];
  }

  // Participantes del paro: cada uno con el tiempo COMPLETO del paro.
  const ROLES = { inicio: "inició", continuidad: "tomó continuidad", finalizo: "finalizó" };
  function horas(min) {
    if (min == null) return "—";
    return `${Math.floor(min / 60)}:${String(Math.round(min % 60)).padStart(2, "0")} h`;
  }
  function iniciales(nombre) {
    return String(nombre || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join("").toUpperCase();
  }
  function pintarParticipantes(el, a) {
    el.innerHTML = "";
    const lista = a.participantes || [];
    $("at-equipo-card").hidden = !lista.length;
    $("at-equipo-dur").textContent = a.duracion && a.duracion.minutos != null
      ? `Paro ${horas(a.duracion.minutos)}${a.duracion.enCurso ? " · en curso" : ""}` : "";
    const ul = document.createElement("ul");
    ul.className = "op-people";
    for (const x of lista) {
      const li = document.createElement("li");
      li.dataset.numero = x.numeroEmpleado;
      li.dataset.rol = x.rolSnapshot || "";
      const actual = a.responsableActual === x.numeroEmpleado && EN_CURSO.includes(a.estado);
      const rs = x.rolSnapshot === "mantenimiento_admin" ? "Administrador" : x.rolSnapshot === "mantenimiento_op" ? "Operador" : "";
      const av = document.createElement("span");
      av.className = "op-avatar";
      av.textContent = iniciales(x.nombre);
      const info = document.createElement("div");
      info.className = "op-grow";
      const n = document.createElement("strong");
      n.textContent = x.nombre || "—";
      const d = document.createElement("span");
      d.className = "op-muted sm";
      d.textContent = [`#${x.numeroEmpleado}`, rs, x.roles.map((r) => ROLES[r] || r).join(", ")].filter(Boolean).join(" · ");
      info.append(n, d);
      li.append(av, info);
      if (actual) {
        const tag = document.createElement("span");
        tag.className = "op-tag azul";
        tag.textContent = "Atiende ahora";
        li.append(tag);
      }
      const tm = document.createElement("span");
      tm.className = "mono op-muted sm";
      tm.title = "Tiempo asignado (el tiempo completo del paro)";
      tm.textContent = horas(x.minutosAsignados);
      li.append(tm);
      ul.appendChild(li);
    }
    el.append(ul);
  }
  function participantesTexto(a) {
    return (a.participantes || []).map((x) => `${x.nombre || x.numeroEmpleado} (${x.roles.map((r) => ROLES[r] || r).join(", ")})`).join(" · ") || null;
  }
  function responsableNombre(a) {
    const p = (a.participantes || []).find((x) => x.numeroEmpleado === a.responsableActual);
    return p ? `${p.nombre || "—"} · #${p.numeroEmpleado}` : a.tecnicoNombre || a.aceptadoPor || null;
  }

  async function cargarCategorias() {
    if (categorias) return;
    const d = await api("GET", "/api/operador/catalogos");
    categorias = d.categorias || [];
    const sel = $("at-categoria");
    for (const c of categorias) {
      const o = document.createElement("option");
      o.value = c.codigo;
      o.textContent = c.nombre;
      sel.appendChild(o);
    }
  }

  function mostrar(paso) {
    for (const p of ["paso-codigo", "paso-confirmar", "paso-atender", "paso-cierre"]) $(p).hidden = p !== paso;
    if (paso !== "paso-atender") detenerReloj();
    window.scrollTo({ top: 0 });
  }

  function ir(ruta, reemplazar) {
    if (location.pathname !== ruta) history[reemplazar ? "replaceState" : "pushState"]({}, "", ruta);
    enrutar();
  }

  /* ---------- 1. Codigo ---------- */

  async function pantallaCodigo() {
    error("");
    mostrar("paso-codigo");
    $("op-codigo").value = "";
    $("op-codigo").focus();
    try {
      const d = await api("GET", "/api/operador/atenciones");
      pintarLista("op-abiertas", d.abiertas, (a) => ({ a, boton: a.esParticipante ? "Continuar" : "Ver", primario: a.esParticipante, ir: `${BASE}/atender/${a.id}` }));
      pintarLista("op-encurso", d.enCurso || [], (a) => ({ a, extra: participantesTexto(a), boton: "Ver / tomar continuidad", ir: `${BASE}/atender/${a.id}` }));
      pintarLista("op-recientes", d.recientes, (a) => ({ a, boton: "Ver", ir: `${BASE}/cierre/${a.id}` }));
    } catch (err) {
      error(err.message);
    }
  }

  function pintarLista(id, items, fn) {
    const ul = $(id);
    ul.innerHTML = "";
    $(id + "-card").hidden = !items.length;
    for (const it of items) {
      const v = fn(it);
      const a = v.a;
      const li = document.createElement("li");
      const info = document.createElement("div");
      info.className = "op-grow";
      const t = document.createElement("strong");
      t.textContent = maquinaTxt(a.reporte) || "—";
      const s = document.createElement("span");
      s.className = "op-muted sm";
      s.textContent = [`Código ${a.codigoReporte}`, a.reporte.linea, v.extra].filter(Boolean).join(" · ");
      info.append(t, s);
      const p = document.createElement("span");
      pill(p, a.estado);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `op-btn ${v.primario ? "primary" : "secondary"} sm`;
      btn.textContent = v.boton;
      btn.addEventListener("click", () => ir(v.ir));
      li.append(info, p, btn);
      ul.appendChild(li);
    }
  }

  $("form-codigo").addEventListener("submit", async (e) => {
    e.preventDefault();
    const codigo = $("op-codigo").value.trim();
    if (!codigo) return error("Ingresa el código de atención.");
    $("op-buscar").disabled = true;
    error("");
    try {
      consulta = await api("GET", `/api/operador/reportes/${encodeURIComponent(codigo)}`);
      pantallaConfirmar();
    } catch (err) {
      error(err.message);
      $("op-codigo").select();
    } finally {
      $("op-buscar").disabled = false;
    }
  });

  /* ---------- 2. Confirmar ---------- */

  function pantallaConfirmar() {
    mostrar("paso-confirmar");
    $("conf-maquina").textContent = maquinaTxt(consulta.reporte) || "—";
    dl($("conf-datos"), datosReporte(consulta.reporte));
    $("conf-aviso").textContent = consulta.aviso || "";
    $("conf-aviso").hidden = !consulta.aviso;
    $("conf-motivo").textContent = consulta.motivo || "";
    $("conf-motivo").hidden = !consulta.motivo;
    $("conf-aceptar").hidden = !consulta.puedeAceptar;
    // Atencion en curso: quien participa continua; otro tecnico puede tomar
    // continuidad; sin numero de empleado, solo consulta.
    const a = consulta.atencion;
    if (a && EN_CURSO.includes(a.estado)) {
      $("conf-motivo").hidden = true;
      $("conf-aceptar").hidden = false;
      $("conf-aceptar").textContent = a.esParticipante ? "Continuar atención"
        : a.puedeTomarContinuidad ? "Ver atención / tomar continuidad" : "Ver atención (solo lectura)";
    } else if (consulta.atencion) {
      $("conf-aceptar").hidden = false;
      $("conf-aceptar").textContent = "Ver reporte";
    } else {
      $("conf-aceptar").textContent = "Iniciar atención";
    }
  }

  $("conf-cancelar").addEventListener("click", () => ir(BASE));

  $("conf-aceptar").addEventListener("click", async () => {
    if (consulta.atencion) {
      return ir(EN_CURSO.includes(consulta.atencion.estado) ? `${BASE}/atender/${consulta.atencion.id}` : `${BASE}/cierre/${consulta.atencion.id}`);
    }
    $("conf-aceptar").disabled = true;
    error("");
    try {
      atencion = await api("POST", `/api/operador/reportes/${encodeURIComponent(consulta.codigo)}/aceptar`);
      recibidaEn = Date.now();
      ir(`${BASE}/atender/${atencion.id}`);
    } catch (err) {
      error(err.message);
    } finally {
      $("conf-aceptar").disabled = false;
    }
  });

  /* ---------- 3. Atender ---------- */

  // Reloj en pantalla: muestra la duracion que calcula el MES y la avanza
  // localmente entre consultas (solo presentacion; no se envia a ningun lado).
  let reloj = null;
  function detenerReloj() {
    clearInterval(reloj);
    reloj = null;
  }
  function pintarReloj() {
    if (!atencion) return;
    const d = atencion.duracion;
    const extra = d && d.enCurso ? Math.floor((Date.now() - recibidaEn) / 60000) : 0;
    $("at-tiempo").textContent = d && d.minutos != null ? horas(d.minutos + extra) : "—";
    $("at-tiempo-lbl").textContent = d && d.enCurso ? "transcurrido" : "duración del paro";
    const ee = atencion.esperaExterna || {};
    if (atencion.estado === "EN_ESPERA_EXTERNA" && ee.inicio) {
      const min = Math.max(0, Math.floor((Date.now() - new Date(ee.inicio).getTime()) / 60000));
      $("at-espera-tiempo").textContent = horas(min);
    }
  }

  function pantallaAtender() {
    if (!EN_CURSO.includes(atencion.estado)) return ir(`${BASE}/cierre/${atencion.id}`, true);
    mostrar("paso-atender");
    const r = atencion.reporte;
    const espera = atencion.estado === "EN_ESPERA_EXTERNA";

    // A. Encabezado
    $("at-eyebrow").textContent = [`Paro ${atencion.codigoReporte}`, r.linea && `Línea ${r.linea}`, r.proceso].filter(Boolean).join(" · ");
    $("at-maquina").textContent = r.maquina || "—";
    $("at-maquina-nombre").textContent = r.maquinaNombre || "";
    pill($("at-estado"), atencion.estado);
    $("at-hero").dataset.estado = atencion.estado;
    $("at-falla").textContent = r.descripcion || "";
    $("at-falla").hidden = !r.descripcion;
    dl($("at-meta"), [
      ["Reportó", r.reportadoPor],
      ["Técnico responsable", responsableNombre(atencion)],
      ["Inicio del paro", fecha(r.inicio)],
      ["Turno", [r.turno, r.grupo && `Grupo ${r.grupo}`].filter(Boolean).join(" · ")],
      ...(atencion.aceptadoEn ? [["Aceptado", `${atencion.aceptadoPor || "—"}${atencion.tecnicoNumeroEmpleado ? ` (#${atencion.tecnicoNumeroEmpleado})` : ""} · ${fecha(atencion.aceptadoEn)}`]] : []),
    ]);
    pintarReloj();
    if (!reloj) reloj = setInterval(pintarReloj, 15000);
    pintarParticipantes($("at-participantes"), atencion);
    dl($("at-datos"), datosReporte(r));

    // Permisos que calcula el servidor (el MES vuelve a validar cada accion):
    //   puedeOperar  -> participa: pausa / reanuda
    //   puedeTomarContinuidad -> otro tecnico puede sumarse
    //   puedeFinalizar -> cualquier tecnico con numero, atencion en curso
    const soloLectura = !atencion.puedeFinalizar && !atencion.puedeOperar && !atencion.puedeTomarContinuidad;
    $("at-solo-lectura").hidden = atencion.esParticipante;
    $("at-solo-lectura").textContent = soloLectura
      ? "Solo lectura: tu usuario no puede intervenir en esta atención."
      : atencion.esParticipante ? ""
        : "No participas todavía en esta atención. Toma continuidad para continuarla, o captura el reporte para finalizarla: quedarás registrado como participante.";
    $("at-continuidad").hidden = !(atencion.puedeTomarContinuidad && !atencion.esParticipante);
    $("at-espera-card").hidden = !atencion.puedeOperar;
    const conCaptura = atencion.puedeFinalizar || (atencion.puedeOperar && espera);
    $("form-finalizar").hidden = !conCaptura;
    $("at-cierre-card").hidden = !conCaptura;
    $("at-volver-lectura").hidden = conCaptura;
    document.querySelector(".op-readonly-actions").hidden = $("at-continuidad").hidden && $("at-volver-lectura").hidden;

    // C. Espera externa
    const ee = atencion.esperaExterna || {};
    $("at-espera-activa").hidden = !espera;
    $("at-espera-form").hidden = espera;
    $("at-espera-card").classList.toggle("activa", espera);
    if (espera) {
      $("at-espera-desde").textContent = `Desde las ${hora(ee.inicio)} · ${fecha(ee.inicio)}`;
      $("at-espera-motivo").textContent = ee.nota || "";
      $("at-espera-motivo").hidden = !ee.nota;
    }
    $("at-espera-estado").hidden = espera || !ee.minutos;
    $("at-espera-estado").innerHTML = "";
    if (!espera && ee.minutos) {
      $("at-espera-estado").append(`Espera externa acumulada: `);
      const b = document.createElement("strong");
      b.textContent = `${ee.minutos} min`;
      $("at-espera-estado").append(b, " · no cuenta como reparación.");
    }

    // B. Borrador del registro tecnico (por atencion, en este equipo).
    if (formDe !== atencion.id) {
      formDe = atencion.id;
      pendientes = { antes: null, despues: null };
      cargarBorrador();
    }

    // D. Evidencias
    pintarEvidenciasAtencion();
    cargarCategorias()
      .then(() => {
        const b = leerBorrador();
        if (b && b.categoria && !$("at-categoria").value) $("at-categoria").value = b.categoria;
        actualizarChecklist();
      })
      .catch((err) => error(err.message));
    if (estadoCierre !== "guardando") setCierre("disponible");
    actualizarChecklist();
  }

  /* ----- Borrador local (solo presentacion: no viaja al servidor hasta cerrar) ----- */
  const CAMPOS = { categoria: "at-categoria", problema: "at-problema", trabajo: "at-trabajo", comentarios: "at-comentarios" };
  const claveBorrador = () => `operador.borrador.${formDe}`;
  function leerBorrador() {
    try {
      return JSON.parse(localStorage.getItem(claveBorrador()) || "null");
    } catch {
      return null;
    }
  }
  function cargarBorrador() {
    const b = leerBorrador() || {};
    for (const [k, id] of Object.entries(CAMPOS)) $(id).value = b[k] || "";
    for (const el of document.querySelectorAll("#form-finalizar .op-field")) el.classList.remove("invalid");
    $("at-borrador-estado").hidden = !Object.values(b).some(Boolean);
    autoAlto();
  }
  function guardarBorrador() {
    if (!formDe) return;
    const b = {};
    for (const [k, id] of Object.entries(CAMPOS)) b[k] = $(id).value;
    const hay = Object.values(b).some(Boolean);
    try {
      if (hay) localStorage.setItem(claveBorrador(), JSON.stringify(b));
      else localStorage.removeItem(claveBorrador());
    } catch {}
    $("at-borrador-estado").hidden = !hay;
  }
  function borrarBorrador(id) {
    try {
      localStorage.removeItem(`operador.borrador.${id}`);
    } catch {}
  }
  function autoAlto() {
    for (const id of ["at-problema", "at-trabajo", "at-comentarios"]) {
      const t = $(id);
      t.style.height = "auto";
      t.style.height = `${Math.min(t.scrollHeight + 2, 280)}px`;
    }
  }
  for (const id of Object.values(CAMPOS)) {
    $(id).addEventListener("input", () => {
      $(id).closest(".op-field").classList.remove("invalid");
      if (id !== "at-categoria") autoAlto();
      guardarBorrador();
      actualizarChecklist();
    });
    $(id).addEventListener("change", () => {
      guardarBorrador();
      actualizarChecklist();
    });
  }

  /* ----- D. Evidencias fotograficas ----- */
  const TIPO_EV = { antes: "Antes", durante: "Durante", despues: "Después" };
  const hayDespues = () => (atencion.fotos || []).some((f) => f.tipo === "despues") || Boolean(pendientes.despues);
  // Como se agrega una foto: al instante (endpoint de evidencias) mientras la
  // API lo permita; si ya no (limite alcanzado), "antes" y "despues" viajan con
  // el cierre, igual que en la pantalla anterior.
  function modoFoto(tipo) {
    if (atencion.puedeAgregarEvidencia) return "inmediata";
    if (atencion.puedeFinalizar && (tipo === "antes" || tipo === "despues")) return "cierre";
    return null;
  }

  function miniatura(f, { pendiente = false } = {}) {
    const fig = document.createElement("figure");
    fig.className = `op-thumb${pendiente ? " pendiente" : ""}`;
    fig.dataset.tipo = f.tipo;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "op-thumb-btn";
    btn.setAttribute("aria-label", `Ampliar fotografía ${TIPO_EV[f.tipo] || f.tipo}`);
    const img = document.createElement("img");
    img.src = f.url;
    img.alt = f.descripcion || TIPO_EV[f.tipo] || f.tipo;
    img.loading = "lazy";
    btn.append(img);
    btn.addEventListener("click", () => (pendiente ? abrirDialogoFoto(f.tipo, pendientes[f.tipo].file, { descripcion: pendientes[f.tipo].descripcion, pendiente: true }) : abrirVisor(f)));
    fig.append(btn);
    const cap = document.createElement("figcaption");
    cap.textContent = pendiente ? "Al cerrar · tocar para cambiar" : f.descripcion || (f.subidoPor ? `#${f.subidoPor.numeroEmpleado || "?"} · ${hora(f.creado)}` : hora(f.creado));
    fig.append(cap);
    if (pendiente) {
      const x = document.createElement("button");
      x.type = "button";
      x.className = "op-thumb-x";
      x.setAttribute("aria-label", "Quitar fotografía");
      x.innerHTML = icon("x");
      x.addEventListener("click", () => {
        URL.revokeObjectURL(pendientes[f.tipo].url);
        pendientes[f.tipo] = null;
        pintarEvidenciasAtencion();
        actualizarChecklist();
      });
      fig.append(x);
    }
    return fig;
  }

  function pintarEvidenciasAtencion() {
    const fotos = atencion.fotos || [];
    const max = atencion.maxFotos || 6;
    const algunaCarga = ["antes", "durante", "despues"].some((t) => modoFoto(t));
    $("at-evidencia-card").hidden = !algunaCarga && !fotos.length;
    $("at-ev-contador").textContent = `${fotos.length} / ${max}`;
    $("at-ev-contador").title = `${fotos.length} de ${max} fotografías registradas en el paro`;
    $("at-ev-ayuda").textContent = atencion.puedeAgregarEvidencia
      ? "JPG o PNG, máximo 5 MB por foto. Se registran al instante, vinculadas al paro y a tu usuario."
      : algunaCarga ? `Se alcanzó el límite de ${max} fotografías registradas: «Antes» y «Después» se adjuntan al cerrar.`
        : "Fotografías registradas en el paro.";
    for (const tipo of ["antes", "durante", "despues"]) {
      const grid = $(`ev-${tipo}`);
      grid.innerHTML = "";
      const deTipo = fotos.filter((f) => f.tipo === tipo);
      for (const f of deTipo) grid.append(miniatura(f));
      if (pendientes[tipo]) grid.append(miniatura({ tipo, url: pendientes[tipo].url, descripcion: pendientes[tipo].descripcion }, { pendiente: true }));
      const modo = modoFoto(tipo);
      if (modo && !(modo === "cierre" && pendientes[tipo])) grid.append(mosaicoAgregar(tipo));
      const n = document.querySelector(`[data-n="${tipo}"]`);
      if (n) n.textContent = deTipo.length ? String(deTipo.length) : "";
    }
    const yaDespues = (atencion.fotos || []).some((f) => f.tipo === "despues");
    const nDespues = (atencion.fotos || []).filter((f) => f.tipo === "despues").length;
    $("at-foto-despues-label").textContent = yaDespues ? String(nDespues) : pendientes.despues ? "al cerrar" : "obligatoria";
    $("at-foto-despues-label").className = `op-ev-n${yaDespues || pendientes.despues ? " ok" : ""}`;
    $("at-ev-nota").hidden = !fotos.length;
  }

  // El selector de archivos se abre con <label for="..."> (activacion nativa):
  // no depende de input.click() programatico, que algunos navegadores
  // moviles bloquean o ignoran sobre inputs ocultos.
  let tipoEleccion = null;
  function etiquetaSelector(tipo, origen, texto, iconName) {
    const l = document.createElement("label");
    l.htmlFor = origen === "camara" ? "at-ev-camara" : "at-ev-archivo";
    l.className = "op-add-opt";
    l.dataset.tipo = tipo;
    l.dataset.origen = origen;
    l.tabIndex = 0;
    l.setAttribute("role", "button");
    l.innerHTML = `${icon(iconName)}<span>${texto}</span>`;
    return l;
  }
  function mosaicoAgregar(tipo) {
    const add = document.createElement("div");
    add.className = `op-thumb-add${TACTIL ? " doble" : ""}`;
    add.dataset.tipo = tipo;
    add.setAttribute("aria-label", `Agregar fotografía ${TIPO_EV[tipo]}`);
    if (TACTIL) add.append(etiquetaSelector(tipo, "camara", "Cámara", "camera"), etiquetaSelector(tipo, "galeria", "Galería", "image"));
    else add.append(etiquetaSelector(tipo, "galeria", "Agregar", "camera"));
    return add;
  }
  // Antes de que el label abra el selector: recordar la categoria y limpiar el
  // input (para que elegir el mismo archivo otra vez si dispare "change").
  document.addEventListener("click", (e) => {
    const l = e.target.closest && e.target.closest("label.op-add-opt, .op-sustituir label");
    if (!l) return;
    if (l.dataset.tipo) tipoEleccion = l.dataset.tipo;
    $(l.htmlFor).value = "";
  });
  document.addEventListener("keydown", (e) => {
    const l = e.target.closest && e.target.closest("label.op-add-opt");
    if (l && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      l.click();
    }
  });

  // Tipo REAL por los primeros bytes (algunos Android entregan file.type vacio
  // y algunas camaras guardan HEIC con nombre .jpg). Formatos: JPG y PNG.
  function formatoReal(file) {
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => {
        const b = new Uint8Array(r.result);
        if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return resolve("jpeg");
        if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return resolve("png");
        resolve(null);
      };
      r.onerror = () => resolve(null);
      r.readAsArrayBuffer(file.slice(0, 8));
    });
  }
  // Nombre con extension correcta (la API valida JPG/PNG por la extension;
  // la camara de algunos dispositivos entrega "image" sin extension).
  function nombreSubida(file, formato) {
    const n = String(file.name || "foto").trim() || "foto";
    if (/\.(jpe?g|png)$/i.test(n)) return n;
    return `${n.replace(/\.[a-z0-9]{1,5}$/i, "")}.${formato === "png" ? "png" : "jpg"}`;
  }
  function tamano(bytes) {
    return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  async function alElegirArchivo(input) {
    const f = input.files && input.files[0];
    if (!f || !tipoEleccion) return;
    const formato = await formatoReal(f);
    if (!formato) {
      input.value = "";
      return error(/heic|heif/i.test(f.type + f.name)
        ? "La foto está en formato HEIC. Solo se aceptan JPG o PNG: en el iPhone/iPad usa Ajustes › Cámara › Formatos › «Más compatible»."
        : "Solo se aceptan fotos JPG o PNG.");
    }
    if (f.size > MAX_FOTO) {
      input.value = "";
      return error(`La foto pesa ${tamano(f.size)} y el máximo es 5 MB. Tómala con menor resolución o elige otra.`);
    }
    error("");
    const previa = $("dlg-foto").open && fotoSel ? { descripcion: $("at-ev-desc").value, pendiente: fotoSel.pendiente } : {};
    abrirDialogoFoto(tipoEleccion, f, { ...previa, formato });
  }
  $("at-ev-camara").addEventListener("change", () => alElegirArchivo($("at-ev-camara")));
  $("at-ev-archivo").addEventListener("change", () => alElegirArchivo($("at-ev-archivo")));

  function abrirDialogoFoto(tipo, file, { descripcion = "", pendiente = false, formato = null } = {}) {
    tipoEleccion = tipo;
    // Sustitucion: se libera la vista previa anterior (salvo que sea la de una foto pendiente vigente).
    if (fotoSel && fotoSel.url && !Object.values(pendientes).some((p) => p && p.url === fotoSel.url)) URL.revokeObjectURL(fotoSel.url);
    const enUso = pendiente && pendientes[tipo] && pendientes[tipo].file === file ? pendientes[tipo].url : null;
    fotoSel = { tipo, file, url: enUso || URL.createObjectURL(file), formato, pendiente };
    $("at-ev-prev").src = fotoSel.url;
    $("dlg-foto-t").textContent = "Agregar fotografía";
    $("dlg-foto-tipo").textContent = TIPO_EV[tipo];
    $("dlg-foto-tipo").className = "op-pill gris";
    $("dlg-foto-info").textContent = `${file.name || "foto"} · ${tamano(file.size)}`;
    $("at-ev-desc").value = descripcion;
    $("dlg-foto-estado").hidden = true;
    $("dlg-foto-prog").hidden = true;
    $("dlg-foto-bar").style.width = "0";
    const modo = modoFoto(tipo);
    $("dlg-foto-modo").classList.remove("error");
    $("dlg-foto-modo").textContent = modo === "cierre"
      ? "Se adjuntará al completar el reporte (ya se alcanzó el límite de fotografías registradas durante la atención)."
      : "Se registrará en el paro con tu usuario. Las fotografías registradas no se pueden eliminar.";
    $("at-ev-agregar").textContent = modo === "cierre" ? (pendiente ? "Guardar cambios" : "Adjuntar al cierre") : "Agregar fotografía";
    // Sustituir antes de subir: camara + galeria en tactil; en escritorio, un selector.
    const [cam, gal] = $("dlg-foto-otra").querySelectorAll("label");
    cam.hidden = !TACTIL;
    gal.querySelector("span").textContent = TACTIL ? "Galería" : "Elegir otra";
    bloquearDialogoFoto(false);
    if (!$("dlg-foto").open) {
      // No modal (con fondo propio): los <label> del dialogo deben poder
      // activar los selectores de archivo, que estan fuera de el.
      abrirDlg($("dlg-foto"), false);
      $("dlg-foto-scrim").hidden = false;
      document.body.classList.add("op-bloqueo");
    }
  }
  let subiendo = false;
  function bloquearDialogoFoto(si) {
    subiendo = si;
    for (const id of ["at-ev-agregar", "dlg-foto-cancelar", "at-ev-desc"]) $(id).disabled = si;
    $("dlg-foto-otra").classList.toggle("bloqueado", si);
  }
  function cerrarDialogoFoto() {
    if (subiendo) return;
    cerrarDlg($("dlg-foto"));
    $("dlg-foto-scrim").hidden = true;
    document.body.classList.remove("op-bloqueo");
    if (fotoSel && fotoSel.url && !Object.values(pendientes).some((p) => p && p.url === fotoSel.url)) URL.revokeObjectURL(fotoSel.url);
    fotoSel = null;
  }
  $("dlg-foto-cancelar").addEventListener("click", cerrarDialogoFoto);
  $("dlg-foto-scrim").addEventListener("click", cerrarDialogoFoto);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("dlg-foto").open) cerrarDialogoFoto();
  });

  $("at-ev-agregar").addEventListener("click", async () => {
    if (!fotoSel) return;
    const { tipo, file } = fotoSel;
    const descripcion = $("at-ev-desc").value.trim();
    const formato = fotoSel.formato || (await formatoReal(file));
    if (modoFoto(tipo) === "cierre") {
      const anterior = pendientes[tipo];
      if (anterior && anterior.url !== fotoSel.url) URL.revokeObjectURL(anterior.url);
      pendientes[tipo] = { file, url: fotoSel.url, descripcion, formato };
      fotoSel = null;
      cerrarDialogoFoto();
      pintarEvidenciasAtencion();
      aviso(`Fotografía «${TIPO_EV[tipo]}» lista: se adjunta al cerrar el paro.`);
      return actualizarChecklist();
    }
    bloquearDialogoFoto(true);
    $("dlg-foto-prog").hidden = false;
    $("dlg-foto-bar").style.width = "0";
    $("at-ev-agregar").textContent = "Subiendo…";
    error("");
    try {
      const base64 = await toB64(file);
      const antes = (atencion.fotos || []).length;
      // La vista previa se conserva hasta que el servidor confirma.
      const r = await apiProgreso("POST", `/api/operador/atenciones/${atencion.id}/evidencias`, {
        fotos: [{ tipo, name: nombreSubida(file, formato), base64, descripcion }],
      }, (p) => {
        $("dlg-foto-bar").style.width = `${Math.round(p * 100)}%`;
        $("at-ev-agregar").textContent = p < 1 ? `Subiendo ${Math.round(p * 100)} %` : "Confirmando…";
      });
      atencion = r;
      recibidaEn = Date.now();
      $("dlg-foto-estado").hidden = false;
      $("dlg-foto-estado").innerHTML = `${icon("check")}<span>Registrada</span>`;
      $("at-ev-agregar").textContent = "Registrada";
      await new Promise((ok) => setTimeout(ok, 500));
      bloquearDialogoFoto(false);
      cerrarDialogoFoto();
      pantallaAtender();
      const nueva = (atencion.fotos || []).length > antes ? atencion.fotos[atencion.fotos.length - 1] : null;
      aviso(`Fotografía «${TIPO_EV[tipo]}» registrada en el paro.`);
      if (nueva) {
        const ult = [...document.querySelectorAll(`#ev-${tipo} .op-thumb`)].pop();
        if (ult) ult.classList.add("nueva");
      }
    } catch (err) {
      // La foto y la descripcion siguen en el dialogo para reintentar.
      bloquearDialogoFoto(false);
      $("dlg-foto-prog").hidden = true;
      $("at-ev-agregar").textContent = "Reintentar";
      $("dlg-foto-modo").textContent = `No se pudo registrar: ${err.message}. La foto sigue aquí; puedes reintentar.`;
      $("dlg-foto-modo").classList.add("error");
    }
  });

  function abrirVisor(f) {
    $("visor-img").src = f.url;
    $("visor-img").alt = f.descripcion || TIPO_EV[f.tipo] || "";
    $("visor-tit").textContent = `${TIPO_EV[f.tipo] || f.tipo}${f.descripcion ? ` · ${f.descripcion}` : ""}`;
    const quien = f.subidoPor ? `Registró #${f.subidoPor.numeroEmpleado || "?"}${f.subidoPor.usuario ? ` (${f.subidoPor.usuario})` : ""}` : f.id ? "" : "Pendiente: se adjunta al cerrar";
    $("visor-meta").textContent = [quien, f.creado ? fecha(f.creado) : null, f.etapa ? `etapa: ${f.etapa}` : null].filter(Boolean).join(" · ");
    abrirDlg($("dlg-visor"));
  }
  $("visor-cerrar").addEventListener("click", () => cerrarDlg($("dlg-visor")));
  $("dlg-visor").addEventListener("click", (e) => e.target === $("dlg-visor") && cerrarDlg($("dlg-visor")));

  /* ----- C. Espera externa ----- */
  for (const chip of document.querySelectorAll("#at-espera-motivos .op-chip")) {
    chip.addEventListener("click", () => {
      motivoEspera = motivoEspera === chip.dataset.motivo ? "" : chip.dataset.motivo;
      for (const c of document.querySelectorAll("#at-espera-motivos .op-chip")) c.setAttribute("aria-checked", String(c.dataset.motivo === motivoEspera));
    });
  }
  function limpiarEspera() {
    motivoEspera = "";
    $("at-espera-nota").value = "";
    for (const c of document.querySelectorAll("#at-espera-motivos .op-chip")) c.setAttribute("aria-checked", "false");
  }

  $("at-espera").addEventListener("click", async () => {
    $("at-espera").disabled = true;
    error("");
    try {
      // Una sola nota (mismo campo de siempre): "Motivo: causa".
      const nota = [motivoEspera, $("at-espera-nota").value.trim()].filter(Boolean).join(": ").slice(0, 500);
      atencion = await api("POST", `/api/operador/atenciones/${atencion.id}/espera-externa`, { nota });
      recibidaEn = Date.now();
      limpiarEspera();
      pantallaAtender();
    } catch (err) {
      error(err.message);
    } finally {
      $("at-espera").disabled = false;
    }
  });

  $("at-reanudar").addEventListener("click", async () => {
    $("at-reanudar").disabled = true;
    error("");
    try {
      atencion = await api("POST", `/api/operador/atenciones/${atencion.id}/reanudar`);
      recibidaEn = Date.now();
      pantallaAtender();
    } catch (err) {
      error(err.message);
    } finally {
      $("at-reanudar").disabled = false;
    }
  });

  $("at-volver-lectura").addEventListener("click", () => ir(BASE));

  $("at-continuidad").addEventListener("click", async () => {
    $("at-continuidad").disabled = true;
    error("");
    try {
      atencion = await api("POST", `/api/operador/atenciones/${atencion.id}/continuidad`);
      recibidaEn = Date.now();
      pantallaAtender();
    } catch (err) {
      error(err.message);
    } finally {
      $("at-continuidad").disabled = false;
    }
  });

  function toB64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("No se pudo leer la foto"));
      reader.readAsDataURL(file);
    });
  }

  // Volver: regresa a la lista SIN cerrar la atencion (queda en curso).
  $("at-volver").addEventListener("click", () => ir(BASE));
  $("at-volver-top").addEventListener("click", () => ir(BASE));

  /* ----- E. Finalizacion ----- */
  // Mismas validaciones que antes (el servidor y el MES las repiten).
  function pendientesCierre() {
    const espera = atencion.estado === "EN_ESPERA_EXTERNA";
    return [
      { k: "categoria", ok: Boolean($("at-categoria").value), txt: "Categoría de falla", msg: "Selecciona la categoría de falla." },
      { k: "problema", ok: Boolean($("at-problema").value.trim()), txt: "Problema detectado", msg: "Describe el problema detectado." },
      { k: "trabajo", ok: Boolean($("at-trabajo").value.trim()), txt: "Trabajo realizado", msg: "Escribe la descripción del trabajo realizado." },
      { k: "despues", ok: hayDespues(), txt: "Fotografía «después»", msg: "La foto «después» es obligatoria: sin evidencia de la reparación terminada no se cierra el paro." },
      { k: "espera", ok: !espera, txt: espera ? "Reanudar la atención (en espera externa)" : "Atención en curso", msg: "Reanuda la atención para poder completar el reporte." },
    ];
  }
  function actualizarChecklist() {
    if (!atencion || $("at-cierre-card").hidden) return;
    const items = pendientesCierre();
    const ul = $("at-checklist");
    ul.innerHTML = "";
    for (const it of items) {
      const li = document.createElement("li");
      li.className = it.ok ? "ok" : "";
      li.dataset.k = it.k;
      li.innerHTML = icon(it.ok ? "check" : "dot");
      li.append(it.txt);
      ul.append(li);
    }
    const faltan = items.filter((i) => !i.ok).length;
    $("at-cierre-card").classList.toggle("listo", !faltan);
    $("at-finalizar").disabled = atencion.estado === "EN_ESPERA_EXTERNA" || ["validando", "guardando", "completado"].includes(estadoCierre);
    if (estadoCierre === "disponible") {
      $("at-cierre-msg").hidden = false;
      $("at-cierre-msg").className = `op-cierre-msg ${faltan ? "" : "ok"}`;
      $("at-cierre-msg").textContent = faltan ? `${faltan === 1 ? "Falta 1 dato" : `Faltan ${faltan} datos`} para cerrar el paro.` : "Todo listo para cerrar el paro.";
    }
  }

  // Estados del boton: disponible · validando · guardando · completado · error
  let estadoCierre = "disponible";
  const TXT_CIERRE = {
    disponible: "Completar reporte y cerrar paro",
    validando: "Validando…",
    guardando: "Guardando y cerrando…",
    completado: "Paro cerrado",
    error: "No se pudo cerrar · reintentar",
  };
  function setCierre(estado, msg) {
    estadoCierre = estado;
    const b = $("at-finalizar");
    b.dataset.estado = estado;
    b.querySelector(".op-cerrar-txt").textContent = TXT_CIERRE[estado];
    b.setAttribute("aria-busy", String(estado === "validando" || estado === "guardando"));
    actualizarChecklist();
    if (msg) {
      $("at-cierre-msg").hidden = false;
      $("at-cierre-msg").className = `op-cierre-msg ${estado === "error" || estado === "disponible" ? "error" : ""}`;
      $("at-cierre-msg").textContent = msg;
    }
  }

  function confirmarCierre() {
    $("dlg-cerrar-maq").textContent = maquinaTxt(atencion.reporte) || "—";
    const cat = (categorias || []).find((c) => c.codigo === $("at-categoria").value);
    const fotos = (atencion.fotos || []).length + Object.values(pendientes).filter(Boolean).length;
    dl($("dlg-cerrar-resumen"), [
      ["Categoría", cat ? cat.nombre : $("at-categoria").value],
      ["Problema", $("at-problema").value.trim()],
      ["Trabajo", $("at-trabajo").value.trim()],
      ["Evidencias", `${fotos} fotografía(s)`],
    ]);
    return new Promise((resolve) => {
      const dlg = $("dlg-cerrar");
      const fin = (v) => {
        $("dlg-cerrar-si").onclick = $("dlg-cerrar-no").onclick = dlg.oncancel = null;
        cerrarDlg(dlg);
        resolve(v);
      };
      $("dlg-cerrar-si").onclick = () => fin(true);
      $("dlg-cerrar-no").onclick = () => fin(false);
      dlg.oncancel = (e) => {
        e.preventDefault();
        fin(false);
      };
      abrirDlg(dlg);
      $("dlg-cerrar-no").focus();
    });
  }

  $("form-finalizar").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (["validando", "guardando", "completado"].includes(estadoCierre)) return;
    error("");
    setCierre("validando");
    const faltan = pendientesCierre().filter((i) => !i.ok);
    for (const el of document.querySelectorAll("#form-finalizar .op-field")) el.classList.toggle("invalid", faltan.some((f) => f.k === el.dataset.campo));
    if (faltan.length) {
      const f = faltan[0];
      setCierre("disponible", f.msg);
      const campo = { categoria: "at-categoria", problema: "at-problema", trabajo: "at-trabajo" }[f.k];
      if (campo) {
        $(campo).focus({ preventScroll: true });
        $(campo).closest(".op-field").scrollIntoView({ behavior: "smooth", block: "center" });
      } else if (f.k === "despues") {
        $("at-ev-cat-despues").scrollIntoView({ behavior: "smooth", block: "center" });
        $("at-ev-cat-despues").classList.add("invalid");
        setTimeout(() => $("at-ev-cat-despues").classList.remove("invalid"), 2400);
      }
      return;
    }
    if (!(await confirmarCierre())) return setCierre("disponible");
    setCierre("guardando");
    const id = atencion.id;
    try {
      const fotos = [];
      for (const tipo of ["antes", "despues"]) {
        const p = pendientes[tipo];
        if (p) fotos.push({ tipo, name: nombreSubida(p.file, p.formato), base64: await toB64(p.file), ...(p.descripcion ? { descripcion: p.descripcion } : {}) });
      }
      const cerrada = await api("POST", `/api/operador/atenciones/${id}/finalizar`, {
        categoria: $("at-categoria").value,
        problemaDetectado: $("at-problema").value.trim(),
        actionTaken: $("at-trabajo").value.trim(),
        comments: $("at-comentarios").value.trim(),
        fotos,
      });
      setCierre("completado");
      borrarBorrador(id);
      await new Promise((r) => setTimeout(r, 700));
      atencion = cerrada;
      recibidaEn = Date.now();
      $("form-finalizar").reset();
      formDe = null;
      for (const p of Object.values(pendientes)) if (p) URL.revokeObjectURL(p.url);
      pendientes = { antes: null, despues: null };
      setCierre("disponible");
      ir(`${BASE}/cierre/${id}`, true);
    } catch (err) {
      // Los datos capturados se conservan (formulario + borrador local).
      setCierre("error", `${err.message}. Tus datos siguen capturados; puedes reintentar.`);
      error(err.message);
      setTimeout(() => estadoCierre === "error" && setCierre("disponible"), 4000);
    }
  });

  /* ---------- 4. Cierre ---------- */

  function pantallaCierre() {
    if (EN_CURSO.includes(atencion.estado)) return ir(`${BASE}/atender/${atencion.id}`, true);
    mostrar("paso-cierre");
    const cerrado = atencion.estado === "CERRADO";
    $("cierre-icono").className = `op-fin-icon ${cerrado ? "" : atencion.estado === "ANULADO" ? "rojo" : "gris"}`;
    $("cierre-icono").innerHTML = icon(atencion.estado === "ANULADO" ? "x" : "check");
    $("cierre-titulo").textContent = cerrado ? "Paro cerrado" : atencion.estado === "ANULADO" ? "Paro anulado" : "Reporte completado";
    $("cierre-sub").textContent = cerrado
      ? `La atención quedó registrada y el paro está cerrado en KOIDE MES${atencion.cerradoEn ? ` (${fecha(atencion.cerradoEn)})` : ""}.`
      : atencion.estado === "ANULADO" ? "Un supervisor anuló este paro." : "Atención terminada (registro histórico anterior al cierre directo).";
    // Solo el historico cerrado con el doble codigo conserva un codigo.
    $("cierre-codigo").hidden = !atencion.codigoCierre;
    $("cierre-codigo").textContent = atencion.codigoCierre || "";
    const ev = $("cierre-evidencias");
    ev.innerHTML = "";
    for (const f of atencion.fotos || []) {
      const fig = miniatura(f);
      fig.querySelector("figcaption").textContent = `${TIPO_EV[f.tipo] || f.tipo}${f.descripcion ? ` · ${f.descripcion}` : ""}`;
      ev.append(fig);
    }
    ev.hidden = !(atencion.fotos || []).length;
    dl($("cierre-datos"), [
      ["Código de atención", atencion.codigoReporte],
      ["Máquina", maquinaTxt(atencion.reporte)],
      ["Categoría", atencion.categoria ? atencion.categoria.nombre : null],
      ["Problema detectado", atencion.problemaDetectado],
      ["Técnicos", participantesTexto(atencion) || atencion.tecnicoNombre || atencion.tecnicoNumeroEmpleado],
      ["Tiempo asignado a cada técnico", atencion.duracion && atencion.duracion.minutos != null ? `${horas(atencion.duracion.minutos)}${atencion.duracion.enCurso ? " (en curso)" : ""}` : null],
      ["Aceptado", fecha(atencion.aceptadoEn)],
      ["Finalizado", fecha(atencion.finalizadoEn)],
      ["Tiempo de respuesta", atencion.responseTimeMinutes != null ? `${atencion.responseTimeMinutes} min` : null],
      ["Tiempo de reparación", atencion.repairTimeMinutes != null ? `${atencion.repairTimeMinutes} min` : null],
      ["Espera externa", atencion.esperaExterna && atencion.esperaExterna.minutos ? `${atencion.esperaExterna.minutos} min` : null],
      ["Duración total del paro", atencion.downtimeMinutes != null ? `${atencion.downtimeMinutes} min` : null],
      ["Evidencia", atencion.fotos.length ? `${atencion.fotos.length} foto(s)` : "Sin fotos"],
      ["Estado", cerrado ? `Cerrado por mantenimiento${atencion.cerradoEn ? ` (${fecha(atencion.cerradoEn)})` : ""}` : atencion.estado === "ANULADO" ? "Anulado por supervisión" : "Atención terminada"],
    ]);
  }

  $("cierre-otro").addEventListener("click", () => ir(BASE));

  /* ---------- Rutas ---------- */

  async function enrutar() {
    error("");
    const m = location.pathname.match(/^\/operador-mantenimiento\/(atender|cierre)\/(\d+)$/);
    if (!m) {
      if (location.pathname !== BASE) history.replaceState({}, "", BASE);
      return pantallaCodigo();
    }
    try {
      if (!atencion || String(atencion.id) !== m[2]) {
        atencion = await api("GET", `/api/operador/atenciones/${m[2]}`);
        recibidaEn = Date.now();
      }
      if (m[1] === "atender") pantallaAtender();
      else pantallaCierre();
    } catch (err) {
      history.replaceState({}, "", BASE);
      await pantallaCodigo();
      error(err.message);
    }
  }

  window.addEventListener("popstate", () => {
    atencion = null;
    enrutar();
  });

  $("op-logout").addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch {}
    location.replace("/login");
  });
  $("op-dashboard").addEventListener("click", () => location.assign("/"));

  api("GET", "/api/auth/me")
    .then((d) => {
      $("op-usuario").textContent = d.user.numeroEmpleado ? `${d.user.nombre} · #${d.user.numeroEmpleado}` : d.user.nombre;
      $("op-dashboard").hidden = d.user.rol !== "mantenimiento_admin";
      $("op-solo-lectura").hidden = Boolean(d.user.numeroEmpleado);
      $("op-flujo").hidden = !d.user.numeroEmpleado;
    })
    .catch(() => {});

  enrutar();
})();
