import { $, eventLabel, eventNameOf, formatTime, copyText, pathnameOf, el, sheetCell, renderJsonTree, dataPaths } from "./util.js";
import { state, frameEvents } from "./store.js";
import { initSplit } from "./split.js";

let ctx;
let els;
let searchQuery = "";

// Selezione e gruppi chiusi indipendenti per ambiente: passando da Top a Pixel e ritorno
// si ritrova esattamente l'evento che si stava guardando.
const viewState = {
  top: { selected: -1, follow: true, collapsed: [] },
  pixel: { selected: -1, follow: true, collapsed: [] },
};

function vs() {
  return viewState[state.frame === "pixel" ? "pixel" : "top"];
}

function uiKey() {
  return "ui:" + state.tabId;
}

// Persistenza tra aperture del popup (chrome.storage.session: vive finché il browser è aperto).
export async function restore() {
  if (state.tabId == null) return;
  try {
    const stored = await chrome.storage.session.get(uiKey());
    const saved = stored[uiKey()];
    if (!saved) return;
    ["top", "pixel"].forEach((frame) => {
      if (saved[frame] && typeof saved[frame].selected === "number") {
        viewState[frame].selected = saved[frame].selected;
        viewState[frame].follow = saved[frame].follow !== false;
        viewState[frame].collapsed = Array.isArray(saved[frame].collapsed) ? saved[frame].collapsed.filter((n) => typeof n === "number") : [];
        viewState[frame].restored = true;
      }
    });
  } catch (e) {}
}

function persistViewState() {
  if (state.tabId == null) return;
  chrome.storage.session.set({ [uiKey()]: viewState }).catch(() => {});
}

export function init(context) {
  ctx = context;
  els = {
    list: $("#events-list"),
    search: $("#events-search"),
    searchClear: $("#search-clear"),
    detailIndex: $("#detail-index"),
    detailName: $("#detail-name"),
    detailTime: $("#detail-time"),
    detailJson: $("#detail-json"),
    detailBody: $("#detail-body"),
    emptyState: $("#empty-state"),
    copyBtn: $("#copy-push"),
    followPin: $("#follow-pin"),
    clearBtn: $("#events-clear"),
    containers: $("#containers-strip"),
    view: $("#events-view"),
    sidebar: $("#events-view .events-sidebar"),
    split: $("#events-split"),
  };
  bind();
  initSplit({ view: els.view, sidebar: els.sidebar, handle: els.split, key: "dlcEventsSplit" });
  return { render, selectEvent };
}

function bind() {
  els.search.addEventListener("input", () => {
    searchQuery = els.search.value.trim().toLowerCase();
    els.searchClear.classList.toggle("is-hidden", !els.search.value);
    render();
  });

  els.search.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    els.search.value = "";
    searchQuery = "";
    els.searchClear.classList.add("is-hidden");
    render();
  });

  els.searchClear.addEventListener("click", () => {
    els.search.value = "";
    searchQuery = "";
    els.searchClear.classList.add("is-hidden");
    els.search.focus();
    render();
  });

  // Selezione su pointerdown: se nel frattempo arrivano eventi e la lista si aggiorna,
  // il click non va perso. "click" resta per la tastiera (Invio/Spazio).
  els.list.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const row = e.target.closest(".event-row");
    if (row) selectEvent(Number(row.dataset.index));
  });
  els.list.addEventListener("click", (e) => {
    const row = e.target.closest(".event-row");
    if (row && e.detail === 0) selectEvent(Number(row.dataset.index));
  });

  // Pin: premuto, la selezione resta sull'evento scelto anche quando ne arrivano di nuovi;
  // rilasciato, si torna a seguire il flusso (l'evento più recente).
  els.followPin.addEventListener("click", () => {
    const view = vs();
    view.follow = !view.follow;
    persistViewState();
    render();
    ctx.toast(view.follow ? "Segui i nuovi eventi" : "Bloccato su questo evento");
  });

  // Svuota la coda: due click, con 3 secondi per il secondo (come la ✕ dell'header). La sessione
  // resta attiva: gli eventi successivi continuano ad arrivare.
  els.clearBtn.addEventListener("click", () => {
    if (clearTimer) {
      disarmClear();
      ctx.clearDebug();
      ctx.toast("Coda eventi svuotata");
      return;
    }
    els.clearBtn.classList.add("is-armed");
    clearTimer = setTimeout(disarmClear, 3000);
    ctx.toast("Premi di nuovo per svuotare la coda eventi");
  });

  els.copyBtn.addEventListener("click", async () => {
    const entry = selectedEntry();
    if (!entry) return;
    // Stesso formato della Copia UAT: incollabile direttamente in una cella di Sheets.
    const ok = await copyText(sheetCell(entry.data));
    ctx.toast(ok ? "Copiato per Sheets" : "Copia non riuscita");
  });

  // Il push è un albero con due zone di copia per riga: il nome copia il path (per la Data
  // Layer Variable), il valore copia il valore. Se c'è una selezione di testo il click non
  // copia: la si sta facendo per copiarla a mano.
  els.detailJson.addEventListener("click", (e) => copyFromTree(e.target));
  els.detailJson.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if (copyFromTree(e.target)) e.preventDefault();
  });
}

let clearTimer = null;
function disarmClear() {
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = null;
  els.clearBtn.classList.remove("is-armed");
}

function copyFromTree(target) {
  const zone = target && target.closest ? target.closest(".json-key, .json-val") : null;
  if (!zone) return false;
  const selection = window.getSelection ? String(window.getSelection()) : "";
  if (selection.length) return false;
  const isPath = zone.classList.contains("json-key");
  const text = isPath ? zone.dataset.path : zone.dataset.value;
  if (text == null) return false;
  copyText(text).then((ok) => {
    if (!ok) return ctx.toast("Copia non riuscita");
    if (isPath) ctx.toast("Path copiato: " + text);
    else ctx.toast("Valore copiato: " + (text.length > 40 ? text.slice(0, 40) + "…" : text));
  });
  return true;
}

export function selectEvent(index, opts) {
  const target = Number(index);
  if (opts && opts.reveal) revealSelected = true;
  const entry = state.session ? state.session.events.find((e) => e.i === target) : null;
  if (entry && entry.frame && entry.frame !== state.frame && ctx.setFrame) ctx.setFrame(entry.frame, { silent: true });
  const view = vs();
  const events = frameEvents();
  view.selected = target;
  // Scegliere un evento che non è il più recente blocca la selezione (il pin si accende da solo);
  // per tornare a seguire il flusso si rilascia il pin. Prima bastava cliccare l'ultimo evento,
  // ma era un comportamento invisibile.
  const isNewest = events.length > 0 && events[events.length - 1].i === target;
  if (!isNewest) view.follow = false;
  persistViewState();
  render();
}

function selectedEntry() {
  const view = vs();
  return frameEvents().find((entry) => entry.i === view.selected) || null;
}

// Un evento corrisponde alla ricerca sul nome/valori (testo) e sui path: cercare
// "ecommerce.items.3.item_category2" deve trovare l'evento che ha quel parametro sul quarto
// item, anche se nel JSON il path non compare come testo.
const pathCache = new WeakMap();
const textCache = new WeakMap();

function pathsOf(data) {
  if (!data || typeof data !== "object") return [];
  let paths = pathCache.get(data);
  if (!paths) {
    paths = dataPaths(data);
    pathCache.set(data, paths);
  }
  return paths;
}

// Il testo su cui si cerca si calcola una volta per push: JSON.stringify a ogni tasto su 500
// eventi grossi si sente, e il push cambia solo quando il background ne manda uno nuovo.
function textOf(entry) {
  const data = entry.data;
  if (!data || typeof data !== "object") return String(data == null ? "" : data).toLowerCase();
  let text = textCache.get(data);
  if (text == null) {
    text = (eventLabel(data) + " " + JSON.stringify(data)).toLowerCase();
    textCache.set(data, text);
  }
  return text;
}

function matches(entry) {
  if (!searchQuery) return true;
  if (textOf(entry).indexOf(searchQuery) !== -1) return true;
  return pathsOf(entry.data).some((path) => path.toLowerCase().indexOf(searchQuery) !== -1);
}

export function render() {
  const session = state.session;
  const events = frameEvents();
  const view = vs();

  // Selezione ripresa da un'apertura precedente: se l'evento bloccato non esiste più (coda
  // svuotata, eventi tagliati) si torna a seguire il flusso. Un pin attivo invece resta tale anche
  // dopo una navigazione: è una scelta esplicita e visibile.
  if (view.restored && events.length) {
    view.restored = false;
    if (!events.some((entry) => entry.i === view.selected)) view.follow = true;
  }

  if (view.follow && events.length) {
    view.selected = events[events.length - 1].i;
  }

  renderContainers(session);
  renderList(session, events);
  renderDetail(session);
}

function renderContainers(session) {
  const containers = session ? session.containers : null;
  const page = containers ? containers.page : [];
  const injected = containers ? containers.injected : [];
  // Visibile solo quando serve: container iniettato già presente in pagina (iniezione doppia).
  if (!containers || !containers.conflict) {
    els.containers.classList.add("is-hidden");
    els.containers.innerHTML = "";
    return;
  }
  els.containers.classList.remove("is-hidden");
  els.containers.innerHTML = "";
  els.containers.appendChild(el("span", "containers-label", "Container"));
  injected.forEach((id) => {
    const badge = el("span", "container-badge" + (page.includes(id) ? " warn" : ""), id + " · iniettato");
    els.containers.appendChild(badge);
  });
  page.forEach((id) => {
    const badge = el("span", "container-badge" + (injected.includes(id) ? " warn" : ""), id + " · pagina");
    els.containers.appendChild(badge);
  });
  if (containers.conflict) {
    els.containers.appendChild(el("span", "container-warn", "già presente nel sito: l'injector non lo carica una seconda volta"));
  }
}

// Riga "ancora": la prima visibile in alto. Dopo la ricostruzione della lista viene rimessa
// esattamente dov'era, così gli eventi che arrivano in cima non spostano ciò che si sta leggendo.
// Vicino alla cima (meno di una riga) conta come "in cima": la lista resta agganciata in alto e
// gli eventi nuovi si vedono comparire. Prima bastavano pochi pixel di scroll (per esempio quelli
// lasciati da scrollIntoView sotto l'intestazione sticky) per sganciarla senza che l'utente
// avesse scorso davvero.
const TOP_STICK_PX = 24;

function captureAnchor() {
  const list = els.list;
  if (list.scrollTop <= TOP_STICK_PX) return null;
  const top = list.getBoundingClientRect().top;
  for (const row of list.querySelectorAll(".event-row")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top) return { index: row.dataset.index, offset: rect.top - top, scrollTop: list.scrollTop };
  }
  return { index: null, offset: 0, scrollTop: list.scrollTop };
}

function restoreAnchor(anchor) {
  const list = els.list;
  if (!anchor) return;
  const row = anchor.index != null ? list.querySelector('.event-row[data-index="' + anchor.index + '"]') : null;
  if (!row) {
    list.scrollTop = anchor.scrollTop;
    return;
  }
  const top = list.getBoundingClientRect().top;
  list.scrollTop += row.getBoundingClientRect().top - top - anchor.offset;
}

let revealSelected = true;
let lastListKey = null;
let lastListFrame = null;

function renderList(session, events) {
  const filtered = events.filter(matches);

  const gap = currentPageGap(session, events);

  // Stessi eventi di prima: si aggiorna solo la riga attiva, senza ricostruire la lista.
  const key =
    state.frame +
    "|" +
    searchQuery +
    "|" +
    vs().collapsed.join(",") +
    "|" +
    (gap ? gap.marker.navId + ":" + gap.otherCount : "") +
    "|" +
    filtered.map((e) => e.i + ":" + e.navId).join(",");
  if (key === lastListKey && els.list.childElementCount) {
    const selected = String(vs().selected);
    els.list.querySelectorAll(".event-row").forEach((row) => row.classList.toggle("active", row.dataset.index === selected));
    revealActive();
    return;
  }
  lastListKey = key;

  // Cambio Top/Pixel: è un'altra lista, si riparte dalla riga selezionata di quell'ambiente.
  const frameChanged = lastListFrame !== state.frame;
  lastListFrame = state.frame;
  const anchor = frameChanged ? null : captureAnchor();
  if (frameChanged) revealSelected = true;
  els.list.innerHTML = "";

  if (!events.length) return;
  if (!filtered.length) {
    els.list.appendChild(el("div", "list-empty", "Nessun evento trovato"));
    return;
  }

  if (gap) els.list.appendChild(pageGapNotice(gap));

  // Quanti eventi (fra quelli mostrati) ha ogni navigazione: va sull'intestazione del gruppo.
  const perNav = {};
  filtered.forEach((e) => (perNav[e.navId] = (perNav[e.navId] || 0) + 1));

  let currentNavId = null;
  for (let idx = filtered.length - 1; idx >= 0; idx--) {
    const entry = filtered[idx];
    if (entry.navId !== currentNavId) {
      currentNavId = entry.navId;
      els.list.appendChild(navDivider(session, entry.navId, perNav[entry.navId]));
    }
    // Gruppo chiuso: l'intestazione resta (è il modo per riaprirlo), le righe no.
    if (isCollapsed(entry.navId)) continue;
    els.list.appendChild(eventRow(entry));
  }

  // Nessuna ancora = l'utente era in cima: ci si torna esattamente, anche se la ricostruzione ha
  // lasciato qualche pixel.
  if (anchor) restoreAnchor(anchor);
  else if (!frameChanged) els.list.scrollTop = 0;
  revealActive();
}

// Si scorre fino alla riga selezionata solo quando la selezione arriva da fuori (es. un link
// o la prima apertura), mai a ogni aggiornamento: altrimenti la lista "tira" mentre si scorre.
function revealActive() {
  if (!revealSelected) return;
  revealSelected = false;
  const activeRow = els.list.querySelector(".event-row.active");
  if (activeRow) activeRow.scrollIntoView({ block: "nearest" });
}

const GAP_DELAY_MS = 5000;
let gapTimer = null;

// Pagina corrente senza eventi nell'ambiente selezionato (es. checkout Shopify: il Top non ha
// dataLayer, tutto passa dal Custom Pixel). Senza avviso la lista mostrerebbe in cima gli eventi
// della pagina precedente e sembrerebbe che non sia successo nulla.
function currentPageGap(session, events) {
  if (!session || !Array.isArray(session.nav) || !session.nav.length || searchQuery) return null;
  const navigations = session.nav.filter((m) => m.type === "navigate");
  const marker = navigations[navigations.length - 1];
  if (!marker) return null;
  // Dalla navigazione corrente in poi (incluse le eventuali navigazioni SPA successive).
  const fromNav = marker.navId;
  if (events.some((e) => e.navId >= fromNav)) return null;
  // Subito dopo una navigazione è normale non avere ancora eventi: l'avviso compare solo se la
  // pagina resta muta per GAP_DELAY_MS. Un timer ridisegna quando il tempo è passato.
  const waited = Date.now() - (marker.ts || 0);
  if (waited < GAP_DELAY_MS) {
    clearTimeout(gapTimer);
    gapTimer = setTimeout(render, GAP_DELAY_MS - waited + 50);
    return null;
  }
  const other = state.frame === "pixel" ? "top" : "pixel";
  const otherCount = frameEvents(other).filter((e) => e.navId >= fromNav).length;
  return { marker, other, otherCount };
}

function pageGapNotice(gap) {
  const wrap = el("div", "page-gap");
  const head = el("div", "nav-divider");
  head.appendChild(el("span", "nav-divider-label", "#" + gap.marker.navId + " · Pagina attuale"));
  if (gap.marker.url) {
    head.title = gap.marker.url;
    head.appendChild(el("span", "nav-divider-url", pathnameOf(gap.marker.url)));
  }
  wrap.appendChild(head);
  const note = el("div", "page-gap-note");
  const here = state.frame === "pixel" ? "Pixel" : "Top";
  const there = gap.other === "pixel" ? "Pixel" : "Top";
  const isCheckout = /\/checkouts?\//.test(gap.marker.url || "");
  let text = "Nessun evento in " + here + " su questa pagina.";
  if (isCheckout && state.frame === "top") text = "Nel checkout Shopify la pagina non ha dataLayer: gli eventi passano dal Custom Pixel.";
  note.appendChild(el("span", null, text));
  if (gap.otherCount) {
    const btn = el("button", "btn btn-quiet", "Vedi " + gap.otherCount + " in " + there);
    btn.type = "button";
    btn.addEventListener("click", () => ctx.setFrame(gap.other));
    note.appendChild(btn);
  }
  wrap.appendChild(note);
  return wrap;
}

function eventRow(entry) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "event-row";
  row.dataset.index = entry.i;
  if (entry.i === vs().selected) row.classList.add("active");

  // Tre tipi di riga: evento di business (in evidenza), evento di sistema gtm.* (tono minore),
  // push senza event — in un dataLayer vecchio (UA) il primo push sono le variabili di pagina,
  // che si leggono, non sono rumore.
  const name = eventNameOf(entry.data);
  if (!name) row.classList.add("is-data");
  else if (name.startsWith("gtm.")) row.classList.add("is-system");
  row.appendChild(el("span", "event-num", String(entry.i)));
  row.appendChild(el("span", "event-name", eventLabel(entry.data)));
  row.appendChild(el("span", "event-time", formatTime(entry.ts).slice(0, 8)));
  return row;
}

// Un click sull'intestazione chiude o riapre il gruppo: è l'unico comando, nessun altro
// elemento in lista (chiudere una pagina vecchia è il gesto più frequente quando si naviga).
function isCollapsed(navId) {
  return vs().collapsed.indexOf(navId) !== -1;
}

function toggleCollapsed(navId) {
  const view = vs();
  const at = view.collapsed.indexOf(navId);
  if (at === -1) view.collapsed.push(navId);
  else view.collapsed.splice(at, 1);
  persistViewState();
  render();
}

function navDivider(session, navId, count) {
  const marker = session && session.nav ? session.nav.find((m) => m.navId === navId) : null;
  const label = marker && marker.type === "spa" ? "Navigazione SPA" : "Navigazione";
  const collapsed = isCollapsed(navId);
  const wrap = el("div", "nav-divider is-toggle" + (collapsed ? " is-collapsed" : ""));
  wrap.tabIndex = 0;
  wrap.setAttribute("role", "button");
  wrap.setAttribute("aria-expanded", collapsed ? "false" : "true");
  wrap.title = collapsed ? "Mostra gli eventi di questa pagina" : "Nascondi gli eventi di questa pagina";
  const caret = el("span", "nav-caret");
  caret.setAttribute("aria-hidden", "true");
  wrap.appendChild(caret);
  wrap.appendChild(el("span", "nav-divider-label", "#" + navId + " · " + label));
  if (marker && marker.url) {
    wrap.title += "\n" + marker.url;
    wrap.appendChild(el("span", "nav-divider-url", pathnameOf(marker.url)));
  }
  if (count) wrap.appendChild(el("span", "nav-divider-count", count === 1 ? "1 evento" : count + " eventi"));
  wrap.addEventListener("click", () => toggleCollapsed(navId));
  wrap.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    toggleCollapsed(navId);
  });
  return wrap;
}

function renderDetail(session) {
  const view = vs();
  const events = frameEvents();
  let entry = selectedEntry();
  if (!entry && events.length) {
    // Evento selezionato non più presente (trim/clear): ripiega sul più recente senza perdere lo stato dell'altro ambiente.
    view.selected = events[events.length - 1].i;
    entry = selectedEntry();
  }

  if (!entry) {
    view.follow = true;
    els.detailIndex.textContent = "–";
    els.detailName.textContent = "Nessun evento";
    els.detailTime.textContent = "";
    els.detailJson.textContent = "";
    delete els.detailJson.dataset.entry;
    els.detailJson.classList.add("is-hidden");
    els.copyBtn.classList.add("is-hidden");
    els.followPin.classList.add("is-hidden");
    renderEmpty(session);
    return;
  }

  els.emptyState.classList.add("is-hidden");
  els.detailIndex.textContent = entry.i;
  els.detailName.textContent = eventLabel(entry.data);
  els.detailTime.textContent = formatTime(entry.ts);
  els.detailTime.title = entry.url || "";
  // Il push si ridisegna solo se cambia evento: lo scroll del dettaglio resta dov'è.
  if (els.detailJson.dataset.entry !== String(entry.i)) {
    els.detailJson.replaceChildren(renderJsonTree(entry.data));
    els.detailJson.dataset.entry = String(entry.i);
    els.detailBody.scrollTop = 0;
  }
  els.detailJson.classList.remove("is-hidden");
  els.copyBtn.classList.remove("is-hidden");
  const locked = !view.follow;
  els.followPin.classList.remove("is-hidden");
  els.followPin.setAttribute("aria-pressed", locked ? "true" : "false");
  const label = locked ? "Bloccato su questo evento: premi per seguire i nuovi" : "Blocca su questo evento";
  els.followPin.title = label;
  els.followPin.setAttribute("aria-label", label);
}

function renderEmpty(session) {
  els.emptyState.classList.remove("is-hidden");
  const heading = el("h3");
  const body = el("div", "empty-body");
  if (!state.target) {
    heading.textContent = "Scegli il sito da testare";
    body.appendChild(el("p", null, state.active.host
      ? "Premi «Testa " + state.active.host + "» qui sopra. Resta agganciato anche quando lavori su altre tab."
      : "Apri il sito in una tab: qui sopra comparirà il pulsante per testarlo."));
  } else if (state.tabId == null) {
    heading.textContent = "Tab di " + state.target.host + " chiusa";
    body.appendChild(el("p", null, "Riapri " + state.target.host + ": verrà riagganciata in automatico, con lo storico raccolto finora."));
  } else if (!session) {
    heading.textContent = "Aggancio in corso…";
    body.appendChild(el("p", null, "Avvio della cattura sulla tab in test."));
  } else if (!frameEvents().length) {
    const other = state.frame === "pixel" ? "top" : "pixel";
    const otherCount = frameEvents(other).length;
    if (state.frame === "pixel") {
      heading.textContent = "Nessun evento dal Pixel";
      body.appendChild(el("p", null, "Compariranno qui appena un Custom Pixel di Shopify scrive nel suo dataLayer."));
    } else if (/\/checkouts?\//.test(state.tabUrl || "")) {
      heading.textContent = "Nessun evento in Top";
      body.appendChild(el("p", null, "Nel checkout Shopify la pagina non ha dataLayer: gli eventi passano dal Custom Pixel."));
    } else {
      heading.textContent = "In attesa di eventi";
      body.appendChild(el("p", null, "Naviga sul sito: ogni push nel dataLayer compare qui in tempo reale."));
    }
    if (otherCount) {
      const btn = el("button", "btn btn-quiet", "Vedi " + otherCount + " in " + (other === "pixel" ? "Pixel" : "Top"));
      btn.type = "button";
      btn.style.marginTop = "10px";
      btn.addEventListener("click", () => ctx.setFrame(other));
      body.appendChild(btn);
    }
    if (!session.active) body.appendChild(el("p", null, "Il debug è in pausa."));
  }
  els.emptyState.innerHTML = "";
  els.emptyState.appendChild(heading);
  els.emptyState.appendChild(body);
}
