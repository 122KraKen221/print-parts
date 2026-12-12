"use strict";

/* ────────────────────────────────────────────────────────────
   Детали на печать — клиентская часть
   ──────────────────────────────────────────────────────────── */

const LS_KEY = "pp_key";
const LS_CACHE = "pp_cache_v1";
const LS_THEME = "pp_theme";
const LS_TAB = "pp_tab";
const MAX_PHOTO_CHARS = 900_000;
const MAX_AUDIO_CHARS = 2_000_000;
const AUDIO_CHUNK = 16000;
const MAX_RECORD_MS = 30000;

// Адрес API. Страница может открываться с другого хоста (GitHub Pages),
// где нет проблемного HTTP/3, а данные лежат на Cloudflare.
const API_ORIGIN = (() => {
  const meta = document.querySelector('meta[name="pp-api"]');
  return ((meta && meta.content) || "").trim().replace(/\/+$/, "");
})();

const STATUS = {
  needed: { label: "Нужно", cls: "needed" },
  queued: { label: "В очереди", cls: "queued" },
  printing: { label: "Печатается", cls: "printing" },
  done: { label: "Напечатано", cls: "done" },
};
const PRIORITY = {
  high: { label: "Срочно", cls: "high" },
  normal: { label: "Обычный", cls: "normal" },
  low: { label: "Когда-нибудь", cls: "low" },
};
const PRIORITY_ORDER = { high: 0, normal: 1, low: 2 };

const state = {
  parts: [],
  models: [],
  colors: [],
  orders: [],
  plastics: [],
  dictionary: [],
  filter: "all",
  orderFilter: "all",
  search: "",
  modelsSearch: "",
  modelsPage: 1,
  sort: "priority",
  printShowDone: false,
  selected: new Set(),
  folderOpen: {},
  editingId: null,
  editingModelId: null,
  editingOrderId: null,
  editingPlasticId: null,
  pendingPhoto: "",
  editPhoto: "",
  editKeepPhoto: false,
  photoFailed: new Set(),
  key: localStorage.getItem(LS_KEY) || "",
  lastSync: null,
  busy: false,
  tab: localStorage.getItem(LS_TAB) || "parts",
  theme: localStorage.getItem(LS_THEME) || "system",
};

let els = {};
let toastTimer = null;
let listening = false;
let recognition = null;
let mediaRecorder = null;
let mediaStream = null;
let mediaChunks = [];
let recordTimer = null;
let recordStartedAt = 0;
let recordCancelled = false;
let micBusy = false;
let installPrompt = null;
let restoreInput = null;
let lastRefreshAttempt = 0;
let refreshPromise = null;
let syncRetryTimer = null;
let syncRetryCount = 0;
let themeMedia = null;
const printedTimers = new Map();
// Куда попадает диктовка: "part" | "model" | "plastic".
let dictationTarget = "part";
// Фото формы моделей: data URL или прямая ссылка.
let modelPhoto = "";
// Фото формы пластиков: data URL или прямая ссылка.
let plasticPhoto = "";
// Откуда взялось фото в форме добавления: id модели или "" — своё/нет фото.
let pendingPhotoSource = "";

/* ── Утилиты ─────────────────────────────────────────────── */

const $ = (sel, root = document) => root.querySelector(sel);

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));

const vibrate = (ms) => { try { navigator.vibrate?.(ms); } catch {} };

function toast(message, isError = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle("error", isError);
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2800);
}

function setSync(mode) {
  const el = els.syncStatus;
  el.classList.toggle("is-offline", mode === "offline");
  if (mode === "loading") { el.textContent = "Загрузка…"; return; }
  if (mode === "saving") { el.textContent = "Сохранение…"; return; }
  if (mode === "offline") {
    el.textContent = navigator.onLine ? "Нет связи с сервером" : "Офлайн · данные с устройства";
    return;
  }
  const date = state.lastSync || new Date();
  el.textContent = "Синхронизировано в " + date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function fmtDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const options = { day: "numeric", month: "short" };
  if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
  return date.toLocaleDateString("ru-RU", options).replace(".", "");
}

function clampQty(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(9999, n));
}

function clampPrice(value) {
  const n = Number(String(value ?? "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(10_000_000, n) * 100) / 100;
}

function clampPrinted(value, qty) {
  const max = clampQty(qty);
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, n);
}

// Вес в граммах и время печати в минутах: пустое или кривое значение = 0.
function clampWeight(value) {
  const n = Number(String(value ?? "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(99999, n) * 10) / 10;
}

function clampPrintMin(value) {
  const n = Number(String(value ?? "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(999999, n));
}

function orderById(id) {
  return state.orders.find((order) => order.id === id) || null;
}

function orderTitle(id) {
  const order = orderById(id);
  return order ? order.title : "";
}

function fmtMoney(value) {
  const n = clampPrice(value);
  return n.toLocaleString("ru-RU", { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + " ₽";
}

function fmtWeight(grams) {
  const g = clampWeight(grams);
  if (!g) return "";
  if (g >= 1000) {
    const kg = Math.round(g / 100) / 10;
    return kg.toLocaleString("ru-RU") + " кг";
  }
  return (Math.round(g * 10) / 10).toLocaleString("ru-RU") + " г";
}

function fmtPrintMin(minutes) {
  const min = clampPrintMin(minutes);
  if (!min) return "";
  if (min < 60) return min + " мин";
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  const hours = h + " " + plural(h, "час", "часа", "часов");
  return m ? hours + " " + m + " мин" : hours;
}

function totalOf(part) {
  return clampPrice((Number(part.price) || 0) * (Number(part.qty) || 0));
}

// Пластик ищется по материалу и цвету без учёта регистра, «ё» и знаков.
function findPlastic(name, color) {
  const nameKey = normalizeKey(name);
  const colorKey = normalizeKey(color);
  if (!nameKey && !colorKey) return null;
  return state.plastics.find(
    (plastic) => normalizeKey(plastic.name) === nameKey && normalizeKey(plastic.color) === colorKey
  ) || null;
}

// Сравниваем наборы слов: «PLA» подходит к «PLA Silk», а «PLA Silk» — нет,
// если в пластике записано только «PLA». Точные совпадения проверяются отдельно.
function plasticWordsMatch(value, query) {
  if (!query) return true;
  if (!value) return false;
  const values = value.split(" ").filter(Boolean);
  const wanted = query.split(" ").filter(Boolean);
  const includesAll = (haystack, needles) => needles.every((word) => haystack.includes(word));
  return includesAll(values, wanted) || includesAll(wanted, values);
}

// Кандидаты на пластик из того, что удалось разобрать в диктовке.
function plasticCandidates(material, color) {
  const materialKey = normalizeKey(material);
  const colorKey = normalizeKey(color);
  if (!materialKey && !colorKey) return [];

  const list = state.plastics.filter((plastic) =>
    (!materialKey || plasticWordsMatch(normalizeKey(plastic.name), materialKey)) &&
    (!colorKey || plasticWordsMatch(normalizeKey(plastic.color), colorKey))
  );
  if (list.length <= 1) return list;

  // Если есть точное совпадение, оно важнее частичного: «пла» не должно
  // спорить с «PLA Silk».
  const exact = list.filter((plastic) =>
    (!materialKey || normalizeKey(plastic.name) === materialKey) &&
    (!colorKey || normalizeKey(plastic.color) === colorKey)
  );
  return exact.length ? exact : list;
}

function normalizeKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleCase(value) {
  const text = String(value || "").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

// Название из архива может прозвучать в другом падеже: «шестерёнку» вместо
// «шестерёнка». Поэтому каждое слово ищем по началу и разрешаем окончание.
function archiveNameRx(name) {
  const words = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[её]/gi, "[её]");
      // Последняя гласная и согласная делаются необязательными: «кнопка» в
      // речи прозвучит как «кнопку», «шестерёнка» — как «шестерёнку».
      return escaped.replace(/([а-яё])([а-яё])$/iu, "[а-яё]*[а-яё]*");
    });
  if (!words.length) return null;
  return new RegExp(`(?<![${CYR}a-z])${words.join("\\s+")}(?![${CYR}a-z])`, "iu");
}

function findArchiveMatch(text, list) {
  const source = String(text || "");
  const sorted = [...list].sort((a, b) => normalizeKey(b.name).length - normalizeKey(a.name).length);
  for (const item of sorted) {
    const rx = archiveNameRx(item.name);
    if (!rx) continue;
    const match = source.match(rx);
    if (match) return { item, match };
  }
  return null;
}

/* ── API ─────────────────────────────────────────────────── */

// На этой сети ломается не только HTTP/3, но и долгие TCP-соединения:
// после ~24 КБ данных соединение перестаёт отвечать. Поэтому каждый запрос
// идёт по своему короткому WebSocket-соединению. Если WebSocket недоступен —
// обычный fetch.

function wsAvailable() {
  return typeof WebSocket !== "undefined";
}

// Если WebSocket для фото не поднялся, не тратим время на него для каждого
// следующего 12-КБ фрагмента: пару минут идём обычным HTTP.
let wsSkipUntil = 0;

function wsRequest(path, method, body, key, timeout) {
  let socket;
  let settled = false;
  let timer = null;
  let rejectPromise = null;
  let chunks = "";

  const promise = new Promise((resolve, reject) => {
    rejectPromise = reject;
    try {
      const target = new URL("/ws", API_ORIGIN || location.origin);
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(target.href);
    } catch (error) {
      settled = true;
      reject(error);
      return;
    }

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket.close(); } catch {}
      fn(value);
    };
    timer = setTimeout(
      () => finish(reject, new Error("WebSocket: таймаут запроса")),
      timeout
    );

    socket.addEventListener("open", () => {
      try {
        // v: 2 — клиент понимает ответы, разбитые на фрагменты.
        socket.send(JSON.stringify({ id: 1, v: 2, path, method, body, key }));
      } catch (error) {
        finish(reject, error);
      }
    });

    socket.addEventListener("message", (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message || message.id !== 1) return;
      // Большой ответ сервер отдаёт несколькими сообщениями.
      if (typeof message.chunk === "string" && message.body === undefined) {
        chunks += message.chunk;
        if (message.done) {
          finish(resolve, { id: 1, status: message.status, body: chunks });
        }
        return;
      }
      finish(resolve, message);
    });

    socket.addEventListener("error", () => finish(reject, new Error("WebSocket: ошибка соединения")));
    socket.addEventListener("close", () => finish(reject, new Error("WebSocket закрыт")));
  });

  return {
    promise,
    abort() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket?.close(); } catch {}
      if (rejectPromise) rejectPromise(new Error("WebSocket: запрос отменён"));
    },
  };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function parseWsResponse(message) {
  const raw = typeof message.body === "string" ? message.body : "";
  const data = parseJson(raw);
  if (message.status >= 200 && message.status < 300) {
    // Обрезанный ответ (бывает на мобильных прокси) нельзя принимать за
    // пустой список — иначе приложение молча останется со старыми данными.
    if (raw.trim() && data === null) throw new Error("Некорректный ответ сервера");
    return data;
  }
  const error = new Error((data && data.error) || ("Ошибка " + message.status));
  error.status = message.status;
  throw error;
}

function httpRequestOnce(path, { method, body, key, timeout, headers }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const promise = (async () => {
    const response = await fetch(API_ORIGIN + "/api" + path, {
      method,
      body,
      cache: "no-store",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-key": key,
        ...headers,
      },
    });
    if (!response.ok) {
      let message = "Ошибка " + response.status;
      try {
        const data = await response.json();
        if (data && data.error) message = data.error;
      } catch {}
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    const raw = await response.text();
    const data = parseJson(raw);
    if (raw.trim() && data === null) throw new Error("Некорректный ответ сервера");
    return data;
  })().finally(() => clearTimeout(timer));

  return {
    promise,
    abort() {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

async function httpApi(path, options) {
  const retries = Number(options.retries) || 0;
  let attempt = 0;
  while (true) {
    const request = httpRequestOnce(path, options);
    try {
      return await request.promise;
    } catch (error) {
      const recoverable = error.name === "AbortError" || error instanceof TypeError;
      if (recoverable && attempt < retries) {
        attempt += 1;
        await sleep(500);
        continue;
      }
      throw error;
    }
  }
}

// Гонка двух каналов: кто ответит первым — тот и выиграл. Для GET это
// безопасно (запрос только читает), а второй канал сразу закрываем.
function firstSuccess(requests) {
  return new Promise((resolve, reject) => {
    let left = requests.length;
    if (!left) {
      reject(new Error("Нет доступных способов связи"));
      return;
    }
    const failures = [];
    for (const request of requests) {
      request.promise.then(
        (value) => {
          for (const other of requests) {
            if (other !== request) {
              try { other.abort?.(); } catch {}
            }
          }
          resolve(value);
        },
        (error) => {
          failures.push(error);
          left -= 1;
          if (left === 0) {
            // 401/403 от сервера важнее сетевой ошибки: покажем экран входа.
            const serverError = failures.find((failure) => failure && failure.status);
            reject(serverError || failures[0] || new Error("Нет связи с сервером"));
          }
        }
      );
    }
  });
}

async function api(path, options = {}) {
  const { timeout = 20000, retries = 0, key = state.key, headers, ...rest } = options;
  const method = String(rest.method || "GET").toUpperCase();
  const body = typeof rest.body === "string"
    ? rest.body
    : (rest.body === undefined || rest.body === null ? undefined : JSON.stringify(rest.body));
  const request = { method, body, key, timeout, headers, retries };

  // 1) Чтение — сразу и WebSocket, и HTTP. Раньше мобильный WebSocket мог
  //    висеть до 20 секунд, и обновление происходило только после таймаута.
  //    Фото идут фрагментами по 12 КБ — их не дублируем, чтобы не жечь
  //    мобильный трафик.
  const photoChunk = /\/photo(?:\?|$)/.test(path);
  if (!photoChunk && wsAvailable() && (method === "GET" || method === "HEAD")) {
    const ws = wsRequest(path, method, body, key, timeout);
    const http = httpRequestOnce(path, request);
    return firstSuccess([
      { promise: ws.promise.then(parseWsResponse), abort: ws.abort },
      { promise: http.promise, abort: http.abort },
    ]);
  }

  // 2) Запись и фрагменты фото — сначала WebSocket, затем обычный HTTP.
  //    Повторять запись параллельно нельзя: можно создать деталь дважды.
  if (wsAvailable() && !(photoChunk && Date.now() < wsSkipUntil)) {
    try {
      const wsTimeout = photoChunk ? Math.min(timeout, 10000) : timeout;
      const message = await wsRequest(path, method, body, key, wsTimeout).promise;
      return parseWsResponse(message);
    } catch (error) {
      if (photoChunk && !(error && error.status)) wsSkipUntil = Date.now() + 120000;
      if (error && error.status) throw error;
    }
  }

  return httpApi(path, request);
}

const PHOTO_CHUNK = 12000;

async function uploadPhoto(partId, dataUrl, onProgress) {
  // Фото по прямой ссылке (https://…) уже сохранено в базе вместе с деталью.
  if (/^https?:\/\//i.test(dataUrl)) return;
  const deadline = Date.now() + 90000;
  for (let offset = 0; offset < dataUrl.length; offset += PHOTO_CHUNK) {
    if (Date.now() > deadline) throw new Error("Фото не загрузилось вовремя");
    const chunk = dataUrl.slice(offset, offset + PHOTO_CHUNK);
    const final = offset + PHOTO_CHUNK >= dataUrl.length;
    await api("/parts/" + encodeURIComponent(partId) + "/photo", {
      method: "PATCH",
      retries: 1,
      timeout: 15000,
      body: JSON.stringify({ offset, chunk, final }),
    });
    if (onProgress) onProgress(Math.min(1, (offset + chunk.length) / dataUrl.length));
  }
}

function queuePhotoUpload(part, photo, previous) {
  const prevPhoto = previous ? previous.photo : "";
  const prevHasPhoto = previous ? Boolean(previous.hasPhoto) : false;
  part.photo = photo;
  part.hasPhoto = true;
  render();

  uploadPhoto(part.id, photo)
    .then(() => {
      if (!state.parts.some((item) => item.id === part.id)) return;
      state.photoFailed.delete(part.id);
      persistCache();
      render();
      toast("Фото загружено: " + part.name);
    })
    .catch(() => {
      if (!state.parts.some((item) => item.id === part.id)) return;
      part.photo = prevPhoto;
      part.hasPhoto = prevHasPhoto;
      state.photoFailed.add(part.id);
      persistCache();
      render();
      toast("Фото не загрузилось: " + part.name + ". Можно добавить позже.", true);
    });
}

async function fetchPhoto(id, onProgress) {
  let offset = 0;
  let total = null;
  const pieces = [];
  const deadline = Date.now() + 120000;

  while (total === null || offset < total) {
    if (Date.now() > deadline) throw new Error("Фото не загрузилось вовремя");
    const data = await api(
      "/parts/" + encodeURIComponent(id) + "/photo?offset=" + offset + "&length=" + PHOTO_CHUNK,
      { timeout: 30000, retries: 2 }
    );
    // Совместимость со старой версией сервера, которая отдавала фото целиком.
    if (data.chunk === undefined && typeof data.photo === "string") return data.photo;

    const chunk = typeof data.chunk === "string" ? data.chunk : "";
    pieces.push(chunk);
    offset += chunk.length;
    if (typeof data.total === "number") total = data.total;
    if (data.done || !chunk) break;
    if (onProgress && total) onProgress(Math.min(1, offset / total));
  }

  return pieces.join("");
}

let photosLoading = false;

async function loadPhotos() {
  if (photosLoading) return;
  photosLoading = true;
  try {
    for (const part of state.parts) {
      if (!part.hasPhoto || part.photo || state.photoFailed.has(part.id)) continue;
      try {
        const photo = await fetchPhoto(part.id);
        if (photo) {
          part.photo = photo;
          render();
        } else {
          part.hasPhoto = false;
          render();
        }
      } catch {
        state.photoFailed.add(part.id);
      }
    }
  } finally {
    photosLoading = false;
  }
}

async function loadPartPhoto(id) {
  const part = state.parts.find((item) => item.id === id);
  if (!part || part.photo) {
    if (part && part.photo) openLightbox(part.photo);
    return;
  }
  setSync("saving");
  try {
    const photo = await fetchPhoto(id);
    state.photoFailed.delete(id);
    if (photo) {
      part.photo = photo;
      part.hasPhoto = true;
      persistCache();
      render();
      openLightbox(photo);
    } else {
      part.hasPhoto = false;
      render();
    }
  } catch (error) {
    toast("Фото не загрузилось: " + error.message, true);
  } finally {
    setSync("ok");
  }
}

function persistCache() {
  const payload = {
    savedAt: Date.now(),
    parts: state.parts,
    models: state.models,
    colors: state.colors,
    orders: state.orders,
    plastics: state.plastics,
    dictionary: state.dictionary,
  };
  try {
    localStorage.setItem(LS_CACHE, JSON.stringify(payload));
  } catch {
    try {
      // Кэш не влез в localStorage — убираем тяжёлые фото и пробуем снова.
      const light = {
        ...payload,
        parts: state.parts.map((part) => ({ ...part, photo: "" })),
        models: state.models.map((model) => ({ ...model, photo: "" })),
        plastics: state.plastics.map((plastic) => ({ ...plastic, photo: "" })),
      };
      localStorage.setItem(LS_CACHE, JSON.stringify(light));
    } catch {}
  }
}

function restoreCache() {
  try {
    const raw = localStorage.getItem(LS_CACHE);
    if (!raw) return;
    const data = JSON.parse(raw);
    const parts = Array.isArray(data) ? data : data.parts;
    if (Array.isArray(parts)) {
      state.parts = parts;
      if (Array.isArray(data.models)) state.models = data.models;
      if (Array.isArray(data.colors)) state.colors = data.colors;
      if (Array.isArray(data.orders)) state.orders = data.orders;
      if (Array.isArray(data.plastics)) state.plastics = data.plastics;
      if (Array.isArray(data.dictionary)) state.dictionary = data.dictionary.map(normalizeDictionaryItem);
      if (data.savedAt) state.lastSync = new Date(data.savedAt);
      applyModelsToParts();
      render();
      renderArchive();
      renderDatalists();
      setSync("ok");
    }
  } catch {}
}

function scheduleSyncRetry() {
  if (syncRetryTimer || !state.key) return;
  // Мобильная сеть часто «просыпается» с задержкой после блокировки экрана:
  // один неудачный запрос не должен оставлять приложение со старыми данными
  // до следующего открытия вкладки.
  const delay = Math.min(30_000, 1500 * Math.pow(2, syncRetryCount));
  syncRetryCount = Math.min(syncRetryCount + 1, 5);
  syncRetryTimer = setTimeout(() => {
    syncRetryTimer = null;
    if (state.key && document.visibilityState === "visible") refresh({ quiet: true });
  }, delay);
}

function autoRefresh() {
  if (!state.key || !els.login.hidden) return;
  // Не дёргаем сеть повторно, если попытка была мгновение назад:
  // focus и visibilitychange приходят почти одновременно.
  if (Date.now() - lastRefreshAttempt < 3000) return;
  refresh({ quiet: true });
}

function refresh({ quiet = false } = {}) {
  if (!state.key) return;
  // Параллельные вызовы (фокус, visibilitychange, online, интервал) не
  // должны дублировать загрузку — иначе ответы приходят вразнобой и
  // перетирают более свежие данные.
  if (refreshPromise) return refreshPromise;
  lastRefreshAttempt = Date.now();
  if (!quiet) setSync("loading");

  refreshPromise = (async () => {
    let failures = 0;
    let staleRechecks = 0;
    for (;;) {
      const baseline = state.lastSync ? state.lastSync.getTime() : 0;
      try {
        const data = await api("/parts", { timeout: 15000 });
        // Пока шёл запрос, пользователь мог сохранить деталь: ответ мог быть
        // снят до этой записи. Не затираем свежие локальные данные старым
        // ответом, а перечитываем ещё раз.
        const current = state.lastSync ? state.lastSync.getTime() : 0;
        if (current !== baseline && staleRechecks < 2) {
          staleRechecks += 1;
          await sleep(150);
          continue;
        }
        const incoming = Array.isArray(data.parts) ? data.parts : [];
        const previous = new Map(state.parts.map((part) => [part.id, part]));
        for (const part of incoming) {
          const old = previous.get(part.id);
          if (old && old.photo && part.hasPhoto) part.photo = old.photo;
        }
        state.parts = incoming;
        if (Array.isArray(data.models)) state.models = data.models;
        if (Array.isArray(data.colors)) state.colors = data.colors;
        if (Array.isArray(data.orders)) state.orders = data.orders;
        if (Array.isArray(data.plastics)) state.plastics = data.plastics;
        if (Array.isArray(data.dictionary)) state.dictionary = data.dictionary.map(normalizeDictionaryItem);
        applyModelsToParts();
        state.lastSync = new Date();
        syncRetryCount = 0;
        if (syncRetryTimer) { clearTimeout(syncRetryTimer); syncRetryTimer = null; }
        persistCache();
        render();
        renderArchive();
        renderDatalists();
        setSync("ok");
        loadPhotos();
        return;
      } catch (error) {
        if (error.status === 401) { setSync("offline"); showLogin(); return; }
        // До трёх быстрых повторов: на телефоне первый запрос после
        // разблокировки часто обрывается, а следующий проходит.
        if (failures < 3) {
          failures += 1;
          await sleep(700 * failures);
          continue;
        }
        setSync("offline");
        scheduleSyncRetry();
        if (!quiet) toast("Не удалось обновить: " + error.message, true);
        return;
      }
    }
  })().finally(() => { refreshPromise = null; });

  return refreshPromise;
}

/* ── Разбор продиктованной фразы ─────────────────────────── */

const CYR = "а-яё";
const RX = (body) => new RegExp(`(?<![${CYR}a-z])(?:${body})(?![${CYR}a-z])`, "iu");

const MATERIALS = [
  // Варианты — до базовых PLA/PETG: разбор берёт первое совпадение,
  // и «пла силк» иначе съедается коротким «пла».
  ["PLA Silk", RX("pla[- ]?silk|пла[- ]?силк")],
  ["PLA Lite", RX("pla[- ]?lite|пла[- ]?лайт|плалайт")],
  ["PLA CF", RX("pla[- ]?cf|пла[- ]?цф")],
  ["PETG CF", RX("petg[- ]?cf|пэтг[- ]?цф|петг[- ]?цф|пд[- ]?цф")],
  ["PETG", RX("petg|петг|пэтг")],
  ["PLA", RX("pla|пла")],
  ["ABS", RX("abs|абс")],
  ["ASA", RX("asa|аса")],
  ["TPU", RX("tpu|тпу|флекс")],
  ["Nylon", RX("nylon|нейлон|капрон")],
  ["PC", RX("polycarbonate|поликарбонат|pc")],
  ["HIPS", RX("hips|хипс")],
  ["PVA", RX("pva|пва")],
  ["Смола", RX("resin|смол[аыуе]|фотополимер")],
];

const COLOR_END = "(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ым|им|ей|ую|юю|ых|их|ыми|ими)?";
const colorRx = (stem, extra = "") => RX(stem + COLOR_END + (extra ? "|" + extra : ""));

const COLORS = [
  ["Серебристый", RX("серебр[а-я]*|silver")],
  ["Золотой", colorRx("золот", "gold")],
  ["Чёрный", colorRx("ч[её]рн", "black")],
  ["Белый", colorRx("бел", "white")],
  ["Серый", colorRx("сер", "gr[ae]y")],
  ["Красный", colorRx("красн", "red")],
  ["Синий", colorRx("син", "blue")],
  ["Голубой", colorRx("голуб", "light\\s+blue")],
  ["Зелёный", colorRx("зел[её]н", "green")],
  ["Жёлтый", colorRx("ж[её]лт", "yellow")],
  ["Оранжевый", colorRx("оранжев", "orange")],
  ["Прозрачный", RX("прозрачн[а-я]*|clear|transparent")],
  ["Розовый", colorRx("розов", "pink")],
  ["Фиолетовый", colorRx("фиолетов", "purple|violet")],
  ["Коричневый", colorRx("коричнев", "brown")],
  ["Бежевый", colorRx("бежев", "beige")],
  ["Бирюзовый", colorRx("бирюзов", "turquoise|teal|cyan")],
  ["Хаки", RX("хаки|khaki")],
];

const QTY_RX = /(?<!\d)(\d{1,4})\s*(?:шт\.?|штук(?:а|и)?|штуч(?:ка|ки|ек)?|pcs?|pc|детал(?:ь|и|ей)|издел(?:ие|ия|ий))(?![а-яёa-z])/iu;
const PRICE_RX = /(?<!\d)(?:цена|ценой|по)?\s*(\d{1,7}(?:[.,]\d{1,2})?)\s*(?:₽|руб(?:\.?|лей|ля|ль)?|р\.)(?![а-яёa-z])/iu;
const LOW_RX = RX("не\\s+срочно|неважно|не\\s+важно|когда[- ]нибудь|потом|низкий|low");
const HIGH_RX = RX("срочно|очень\\s+важно|важно|асап|asap|high");
const CMD_RX = /^\s*(?:добавь|добавить|напечатай|напечатать|запиши|записать|мне\s+нужно|нужно|надо)\s+/iu;
const COLOR_MARK_RX = /(?:^|\s)(?:цвет|цвета|цветом)\s+([а-яёa-z][а-яёa-z\- ]{2,48})/iu;
// Время печати: «2 часа 40 минут», «90 мин», «1ч». Минутная часть тянется за часами обязательно.
const TIME_RX = /(?<!\d)\d{1,3}\s*(?:час(?:а|ов)?|ч\b|h\b)(?:\s*\d{1,2}\s*(?:мин(?:ут(?:ы|у)?)?|m(?:in)?))?|(?<!\d)\d{1,4}\s*(?:мин(?:ут(?:ы|у)?)?|m(?:in)?\b)/iu;

function parsePhrase(text) {
  let s = " " + String(text || "").replace(/\s+/g, " ").trim() + " ";
  const result = {
    name: "", qty: 1, material: "", color: "", priority: "normal",
    price: 0, link: "", weight: 0, printMin: 0, modelId: "", modelName: "",
  };

  // Сначала ищем модель из архива: её название, цена и параметры важнее
  // общих правил разбора.
  const modelMatch = findArchiveMatch(s, state.models);
  if (modelMatch) {
    const model = modelMatch.item;
    result.name = model.name;
    result.modelId = model.id;
    result.modelName = model.name;
    result.link = model.link || "";
    result.price = clampPrice(model.price);
    result.weight = clampWeight(model.weight);
    result.printMin = clampPrintMin(model.printMin);
    s = s.replace(modelMatch.match[0], " ");
  }

  const qty = s.match(QTY_RX);
  if (qty) {
    result.qty = Math.max(1, Math.min(9999, parseInt(qty[1], 10)));
    s = s.replace(qty[0], " ");
  }

  const price = s.match(PRICE_RX);
  if (price) {
    result.price = clampPrice(price[1]);
    s = s.replace(price[0], " ");
  }

  // Вес печати: «250 грамм», «полкило».
  const grams = s.match(/(?<!\d)(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:г\b|гр\b|грамм\w*|g\b)/iu);
  if (grams) {
    result.weight = clampWeight(grams[1]);
    s = s.replace(grams[0], " ");
  } else {
    const kg = s.match(/(?<!\d)(\d{1,2}(?:[.,]\d{1,3})?)\s*(?:кг|kg)\b/iu);
    if (kg) {
      result.weight = clampWeight(Number(kg[1].replace(",", ".")) * 1000);
      s = s.replace(kg[0], " ");
    }
  }

  // Время печати: «2 часа 15 минут», «90 мин».
  const time = s.match(TIME_RX);
  if (time) {
    result.printMin = clampPrintMin(spokenDurationToMinutes(time[0]));
    s = s.replace(time[0], " ");
  }

  for (const [label, rx] of MATERIALS) {
    const match = s.match(rx);
    if (match) { result.material = label; s = s.replace(match[0], " "); break; }
  }

  // Цвета из архива ищутся целиком, чтобы «космический серый» не превратился
  // в «серый». Незнакомый цвет после слова «цвет» тоже принимаем.
  const colorMatch = findArchiveMatch(s, state.colors);
  if (colorMatch) {
    result.color = colorMatch.item.name;
    s = s.replace(colorMatch.match[0], " ");
  } else {
    for (const [label, rx] of COLORS) {
      const match = s.match(rx);
      if (match) { result.color = label; s = s.replace(match[0], " "); break; }
    }
  }

  if (!result.color) {
    const colorMark = s.match(COLOR_MARK_RX);
    if (colorMark) {
      let phrase = colorMark[1].trim();
      phrase = phrase.split(/[,.;]|\s+(?:и|с|со|для|под|на|в|из|материал|количество)\s+/iu)[0].trim();
      if (phrase.length >= 3) {
        result.color = titleCase(phrase);
        s = s.replace(colorMark[0], " ");
      }
    }
  }

  if (LOW_RX.test(s)) { result.priority = "low"; s = s.replace(LOW_RX, " "); }
  else if (HIGH_RX.test(s)) { result.priority = "high"; s = s.replace(HIGH_RX, " "); }

  while (CMD_RX.test(s)) s = s.replace(CMD_RX, " ");

  s = s
    .replace(/[;,]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s,;.:\-–—]+|[\s,;.:\-–—]+$/g, "");

  const stopStart = /^(?:из|с|со|для|под|на|в|и|цвета|цвет|материала|материал)\s+/iu;
  while (stopStart.test(s)) s = s.replace(stopStart, "");
  const stopEnd = /\s+(?:из|с|со|для|под|на|в|и|цвета|цвет|материала|материал)$/iu;
  while (stopEnd.test(s)) s = s.replace(stopEnd, "");
  if (result.color) {
    s = s.replace(/\s*цвет(?:а|ом)?\s*$/iu, " ");
    s = s.replace(/^\s*цвет(?:а|ом)?\s+/iu, " ");
  }

  s = s.trim().replace(/^[\s,;.:\-–—]+|[\s,;.:\-–—]+$/g, "");

  if (s) result.name = titleCase(s);
  return result;
}

/* ── Отрисовка ───────────────────────────────────────────── */

function counts() {
  const result = { needed: 0, queued: 0, printing: 0, done: 0 };
  for (const part of state.parts) {
    if (result[part.status] !== undefined) result[part.status] += 1;
  }
  return result;
}

function visibleParts() {
  const query = state.search.trim().toLowerCase();
  let list = state.parts.filter((part) => state.filter === "all" || part.status === state.filter);

  if (state.orderFilter === "none") {
    list = list.filter((part) => !part.orderId);
  } else if (state.orderFilter !== "all") {
    list = list.filter((part) => part.orderId === state.orderFilter);
  }

  // Завершённые заказы живут в архиве внизу. В обычном списке их папок нет;
  // поиск, фильтр статуса или выбранный заказ возвращают их обратно.
  if (state.filter === "all" && !query && state.orderFilter === "all") {
    list = list.filter((part) => {
      if (!part.orderId) return true;
      const order = orderById(part.orderId);
      return !order || order.status !== "done";
    });
  }

  if (query) {
    list = list.filter((part) =>
      [part.name, part.material, part.color, part.note, part.link, orderTitle(part.orderId)]
        .some((value) => String(value || "").toLowerCase().includes(query))
    );
  }

  const sort = state.sort;
  list.sort((a, b) => {
    if (sort === "priority") {
      const doneDiff = Number(a.status === "done") - Number(b.status === "done");
      if (doneDiff) return doneDiff;
      const priorityDiff = (PRIORITY_ORDER[a.priority] ?? 1) - (PRIORITY_ORDER[b.priority] ?? 1);
      if (priorityDiff) return priorityDiff;
      return new Date(b.createdAt) - new Date(a.createdAt);
    }
    if (sort === "newest") return new Date(b.createdAt) - new Date(a.createdAt);
    if (sort === "name") return String(a.name).localeCompare(String(b.name), "ru");
    if (sort === "qty") return Number(b.qty) - Number(a.qty);
    return 0;
  });

  return list;
}

function render() {
  if (!els.parts) return;

  const stat = counts();
  els.countNeeded.textContent = stat.needed;
  els.countQueued.textContent = stat.queued;
  els.countPrinting.textContent = stat.printing;
  els.countDone.textContent = stat.done;

  document.querySelectorAll(".stat").forEach((button) => {
    button.classList.toggle("active", state.filter === button.dataset.filter);
  });
  document.querySelectorAll("#filter-chips .chip").forEach((button) => {
    button.classList.toggle("active", state.filter === button.dataset.filter);
  });

  const total = state.parts.length;
  els.progressBar.style.width = total ? Math.round((stat.done / total) * 100) + "%" : "0%";
  els.progressText.textContent = stat.done + " из " + total;

  const list = visibleParts();
  const defaultView = state.filter === "all" && !state.search.trim() && state.orderFilter === "all";
  els.listCount.textContent = defaultView
    ? list.length === total
      ? total + " " + plural(total, "деталь", "детали", "деталей")
      : list.length + " из " + total + " " + plural(total, "детали", "деталей", "деталей")
    : list.length + " из " + total;

  const listSum = list.reduce((sum, part) => sum + totalOf(part), 0);
  if (els.listTotal) {
    els.listTotal.textContent = listSum > 0 ? "· " + fmtMoney(listSum) : "";
    els.listTotal.hidden = listSum <= 0;
  }

  for (const id of [...state.selected]) {
    if (!state.parts.some((part) => part.id === id)) state.selected.delete(id);
  }

  els.parts.innerHTML = partsListHtml(list) || emptyHtml({ archivedOnly: defaultView && state.parts.length > 0 });
  bindFolderToggles();

  const allChecked = list.length > 0 && list.every((part) => state.selected.has(part.id));
  els.selectAll.checked = allChecked;
  els.selectAll.indeterminate = !allChecked && list.some((part) => state.selected.has(part.id));

  updateBulkBar();
  renderTabs();
  renderOrders();
  renderPrintList();
  renderOrderOptions();
  renderPlastics();
  renderDictionary();
  renderArchive();
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function partRowHtml(part, showOrderBadge = true) {
  const status = STATUS[part.status] || STATUS.needed;
  const priority = PRIORITY[part.priority] || PRIORITY.normal;
  const materialLine = [part.material, part.color].filter(Boolean).join(" · ");
  const checked = state.selected.has(part.id) ? " checked" : "";
  const price = clampPrice(part.price);
  const total = totalOf(part);
  const printed = clampPrinted(part.printedQty, part.qty);
  const orderName = showOrderBadge && part.orderId ? orderTitle(part.orderId) : "";
  const specs = [];
  if (clampWeight(part.weight) > 0) specs.push(fmtWeight(part.weight));
  if (clampPrintMin(part.printMin) > 0) specs.push(fmtPrintMin(part.printMin));
  const thumb = part.photo
    ? `<img src="${esc(part.photo)}" alt="" loading="lazy" data-photo>`
    : part.hasPhoto
      ? `<button type="button" class="photo-load" data-load-photo title="Показать фото" aria-label="Показать фото"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-5 4 4 3-3 4 4"/></svg></button>`
    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 17v3h10v-3"/><path d="M12 12v2"/></svg>`;

  const options = Object.entries(STATUS)
    .map(([value, meta]) => `<option value="${value}"${value === part.status ? " selected" : ""}>${meta.label}</option>`)
    .join("");

  return `
    <div class="part-row ${part.status === "done" ? "is-done" : ""}" data-id="${esc(part.id)}">
      <input type="checkbox" class="row-check"${checked} aria-label="Выбрать ${esc(part.name)}">
      <div class="p-thumb${part.photo || part.hasPhoto ? " has" : ""}">${thumb}</div>
      <div class="p-main">
        <div class="p-title">
          <button type="button" class="p-name" data-edit>${esc(part.name)}</button>
        </div>
        <div class="p-meta">
          ${materialLine ? `<span class="badge mat">${esc(materialLine)}</span>` : ""}
          ${specs.length ? `<span class="badge spec">${esc(specs.join(" · "))}</span>` : ""}
          ${orderName ? `<span class="badge order" title="${esc(orderName)}">${esc(orderName)}</span>` : ""}
          ${part.priority === "high" ? `<span class="badge prio high">${priority.label}</span>` : ""}
          ${part.priority === "low" ? `<span class="badge prio low">${priority.label}</span>` : ""}
          ${part.link ? `<a class="p-link" href="${esc(part.link)}" target="_blank" rel="noopener noreferrer">Модель ↗</a>` : ""}
          <span class="p-date">${fmtDate(part.createdAt)}</span>
          ${part.note ? `<span class="p-note">${esc(part.note)}</span>` : ""}
        </div>
      </div>
      <div class="p-qty" aria-label="Напечатано ${printed} из ${part.qty}">
        <button type="button" class="step-btn" data-printed="-1"${printed <= 0 ? " disabled" : ""} aria-label="Уменьшить напечатанное">−</button>
        <span class="printed-count"><b>${printed}</b> из ${part.qty}</span>
        <button type="button" class="step-btn" data-printed="1"${printed >= part.qty ? " disabled" : ""} aria-label="Увеличить напечатанное">+</button>
      </div>
      <div class="p-price"${price > 0 ? "" : ' data-empty="1"'}>
        ${price > 0 ? `<b>${esc(fmtMoney(total))}</b><span>${part.qty > 1 ? esc(fmtMoney(price)) + " × " + part.qty : "за шт"}</span>` : `<span>—</span>`}
      </div>
      <select class="status-select st-${status.cls}" aria-label="Статус: ${esc(part.name)}">${options}</select>
      <button type="button" class="icon-btn row-more" data-edit aria-label="Изменить ${esc(part.name)}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>
      </button>
    </div>`;
}

function partsStats(parts) {
  let qty = 0;
  let printed = 0;
  let sum = 0;
  let weight = 0;
  let printMin = 0;
  for (const part of parts) {
    const count = Number(part.qty) || 0;
    qty += count;
    printed += clampPrinted(part.printedQty, part.qty);
    sum += totalOf(part);
    weight += clampWeight(part.weight) * count;
    printMin += clampPrintMin(part.printMin) * count;
  }
  return { parts, qty, printed, sum, weight, printMin };
}

function isFolderOpen(order) {
  if (state.search.trim() || state.filter !== "all" || state.orderFilter !== "all") return true;
  const saved = state.folderOpen[order.id];
  if (saved !== undefined) return saved;
  return order.status === "active";
}

function orderFolderHtml(order, parts) {
  const stats = partsStats(parts);
  const open = isFolderOpen(order);
  const due = dueInfo(order);
  const progress = stats.qty ? Math.round((stats.printed / stats.qty) * 100) : 0;
  const actions = order.status === "active"
    ? `<span class="folder-actions">
         <button type="button" class="folder-action" data-folder-edit>Переименовать</button>
         <button type="button" class="folder-action" data-folder-complete>Завершить</button>
       </span>`
    : `<span class="folder-actions">
         <button type="button" class="folder-action" data-folder-restore>Вернуть в работу</button>
       </span>`;
  const bits = [
    `<span class="folder-stat">${stats.parts.length} ${plural(stats.parts.length, "деталь", "детали", "деталей")} · ${stats.qty} шт</span>`,
    stats.sum > 0 ? `<span class="folder-stat folder-money">${esc(fmtMoney(stats.sum))}</span>` : "",
    stats.printMin > 0 ? `<span class="folder-stat">${esc(fmtPrintMin(stats.printMin))}</span>` : "",
    stats.weight > 0 ? `<span class="folder-stat">${esc(fmtWeight(stats.weight))}</span>` : "",
    due ? `<span class="order-due ${due.cls}">${esc(due.text)}</span>` : "",
  ].filter(Boolean);

  return `
    <details class="order-folder${order.status === "done" ? " is-archived" : ""}" data-order-folder="${esc(order.id)}"${open ? " open" : ""}>
      <summary class="folder-summary">
        <span class="folder-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2.5h8.5A1.5 1.5 0 0 1 21 10v7.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>
        </span>
        <span class="folder-main">
          <span class="folder-title">${esc(order.title)}</span>
          <span class="folder-stats">${bits.join("")}</span>
          ${actions}
        </span>
        <span class="folder-progress" aria-label="Напечатано ${stats.printed} из ${stats.qty}">
          <span class="progress"><span class="progress-bar" style="width:${progress}%"></span></span>
          <span>${stats.printed}/${stats.qty}</span>
        </span>
        <span class="folder-caret" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>
        </span>
      </summary>
      <div class="folder-parts">${parts.length
        ? parts.map((part) => partRowHtml(part, false)).join("")
        : `<p class="folder-empty">В заказе пока нет деталей — добавьте их кнопкой «В заказ».</p>`}</div>
    </details>`;
}

function partsListHtml(list) {
  const groups = new Map();
  const loose = [];
  const defaultView = state.filter === "all" && !state.search.trim() && state.orderFilter === "all";

  // В обычном виде показываем и только что созданные пустые заказы — иначе
  // новая папка появлялась бы лишь внизу, вне поля зрения.
  if (defaultView) {
    for (const order of state.orders) {
      if (order.status === "active") groups.set(order.id, { order, parts: [] });
    }
  }

  for (const part of list) {
    const order = part.orderId ? orderById(part.orderId) : null;
    if (!order) {
      loose.push(part);
      continue;
    }
    const group = groups.get(order.id);
    if (group) group.parts.push(part);
    else groups.set(order.id, { order, parts: [part] });
  }

  const folders = [...groups.values()].sort((a, b) => {
    const archived = Number(a.order.status !== "active") - Number(b.order.status !== "active");
    if (archived) return archived;
    return new Date(b.order.createdAt || 0) - new Date(a.order.createdAt || 0);
  });

  if (!folders.length) return loose.map((part) => partRowHtml(part)).join("");

  const foldersHtml = folders.map(({ order, parts }) => orderFolderHtml(order, parts)).join("");
  if (!loose.length) return foldersHtml;

  return foldersHtml + `
    <div class="loose-parts">
      <div class="loose-head">Без заказа <span>${loose.length} ${plural(loose.length, "деталь", "детали", "деталей")}</span></div>
      ${loose.map((part) => partRowHtml(part)).join("")}
    </div>`;
}

function bindFolderToggles() {
  if (!els.parts) return;
  for (const folder of els.parts.querySelectorAll("details[data-order-folder]")) {
    folder.addEventListener("toggle", () => {
      // При поиске и фильтрах папки раскрываются сами — это не выбор пользователя.
      if (state.search.trim() || state.filter !== "all" || state.orderFilter !== "all") return;
      state.folderOpen[folder.dataset.orderFolder] = folder.open;
    });
  }
}

function emptyHtml({ archivedOnly = false } = {}) {
  const filtered = state.parts.length > 0;
  return `
    <div class="empty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 17v3h10v-3"/><path d="M9 20h6"/><path d="M12 12v2"/>
      </svg>
      <h3>${archivedOnly ? "Активных работ нет" : filtered ? "Ничего не найдено" : "Пока пусто"}</h3>
      <p>${archivedOnly
        ? "Завершённые заказы находятся в архиве ниже. Их детали можно открыть через фильтр по заказу."
        : filtered
          ? "Попробуйте изменить фильтр или поисковый запрос."
          : "Продиктуйте первую деталь — она появится здесь и сразу станет доступна на всех устройствах."}</p>
    </div>`;
}

/* ── Вкладки, заказы и пластики ─────────────────────────── */

function switchTab(tab) {
  const valid = ["parts", "print", "models", "plastics", "dictionary"];
  const next = valid.includes(tab) ? tab : "parts";
  state.tab = next;
  // Смена вкладки глушит активную диктовку: микрофон один на всё приложение.
  if (listening && dictationTarget !== (next === "models" ? "model" : next === "plastics" ? "plastic" : "part")) {
    dictationTarget = next === "models" ? "model" : next === "plastics" ? "plastic" : "part";
    toggleMic();
  }
  try { localStorage.setItem(LS_TAB, next); } catch {}
  for (const button of document.querySelectorAll("[data-tab]")) {
    const active = button.dataset.tab === next;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== next;
  }
}

function renderTabs() {
  const setBadge = (el, count) => {
    if (!el) return;
    el.textContent = count ? String(count) : "";
    el.hidden = !count;
  };
  setBadge(els.tabBadgeModels, state.models.length);
  setBadge(els.tabBadgePlastics, state.plastics.length);
  setBadge(els.tabBadgeDictionary, state.dictionary.length);
  const pending = printGroups().filter((group) => group.remaining > 0).length;
  setBadge(els.tabBadgePrint, pending);
}

function orderOptionsHtml({ includeDone = false, selected = "", keepOrderId = "", noneLabel = "Без заказа" } = {}) {
  const options = [];
  if (noneLabel !== null) options.push(`<option value="">${esc(noneLabel)}</option>`);
  const sorted = [...state.orders].sort((a, b) => {
    if (a.status !== b.status) return a.status === "active" ? -1 : 1;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });
  for (const order of sorted) {
    // Завершённый заказ показываем только у детали, которая уже в нём лежит:
    // перенести работу в архив или добавить туда новую нельзя.
    if (!includeDone && order.status !== "active" && order.id !== keepOrderId) continue;
    const suffix = order.status === "done" ? " (архив)" : "";
    options.push(
      `<option value="${esc(order.id)}"${order.id === selected ? " selected" : ""}>${esc(order.title + suffix)}</option>`
    );
  }
  return options.join("");
}

function renderOrderOptions() {
  if (els.fOrder) {
    const current = els.fOrder.value;
    els.fOrder.innerHTML = orderOptionsHtml();
    if ([...els.fOrder.options].some((option) => option.value === current)) els.fOrder.value = current;
  }
  if (els.eOrder) {
    const current = els.eOrder.value;
    const editing = state.editingId ? state.parts.find((part) => part.id === state.editingId) : null;
    const keepOrderId = editing ? editing.orderId || "" : "";
    els.eOrder.innerHTML = orderOptionsHtml({ selected: current, keepOrderId });
    if ([...els.eOrder.options].some((option) => option.value === current)) els.eOrder.value = current;
  }
  if (els.orderFilter) {
    const current = state.orderFilter;
    const sorted = [...state.orders].sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });
    const options = [
      `<option value="all">Все заказы</option>`,
      `<option value="none">Без заказа</option>`,
      ...sorted.map((order) => `<option value="${esc(order.id)}">${esc(order.title + (order.status === "done" ? " (архив)" : ""))}</option>`),
    ];
    els.orderFilter.innerHTML = options.join("");
    if ([...els.orderFilter.options].some((option) => option.value === current)) {
      els.orderFilter.value = current;
    } else {
      state.orderFilter = "all";
      els.orderFilter.value = "all";
    }
  }
}

function orderStats(orderId) {
  return partsStats(state.parts.filter((part) => part.orderId === orderId));
}

function dueInfo(order) {
  // Завершённый заказ лежит в архиве: срок больше не актуален и не может быть просрочен.
  if (!order || order.status !== "active") return null;
  if (!order.dueDate) return null;
  const due = new Date(order.dueDate + "T00:00:00");
  if (Number.isNaN(due.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((due - today) / 86400000);
  let text;
  if (days < 0) {
    text = "просрочен на " + Math.abs(days) + " " + plural(Math.abs(days), "день", "дня", "дней");
  } else if (days === 0) {
    text = "сдать сегодня";
  } else if (days === 1) {
    text = "сдать завтра";
  } else {
    text = "до " + due.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  }
  return { text, cls: days < 0 ? "overdue" : days <= 2 ? "soon" : "" };
}

function orderCardHtml(order, archived) {
  const stats = orderStats(order.id);
  const progress = stats.qty ? Math.round((stats.printed / stats.qty) * 100) : 0;
  const due = dueInfo(order);
  const partsHtml = stats.parts.length
    ? stats.parts.map((part) => `
        <button type="button" class="order-part${part.status === "done" ? " is-done" : ""}" data-order-part="${esc(part.id)}">
          <b>${esc(part.name)}</b> ×${part.qty}
        </button>`).join("")
    : `<span class="order-empty" style="padding:0">В заказе пока нет деталей</span>`;
  const actions = archived
    ? `<button type="button" data-order-restore>Вернуть</button>
       <button type="button" class="danger" data-order-delete>Удалить</button>`
    : `<button type="button" data-order-edit>Переименовать</button>
       <button type="button" data-order-complete>Завершить</button>
       <button type="button" class="danger" data-order-delete>Удалить</button>`;

  return `
    <div class="order-card${archived ? " is-done" : ""}" data-order-id="${esc(order.id)}">
      <div class="order-head">
        <div class="order-title-wrap">
          <div class="order-title">${esc(order.title)}</div>
          <span class="order-meta">${stats.parts.length} ${plural(stats.parts.length, "деталь", "детали", "деталей")} · ${stats.qty} шт · ${esc(fmtMoney(stats.sum))}${stats.printMin > 0 ? " · " + esc(fmtPrintMin(stats.printMin)) : ""}${stats.weight > 0 ? " · " + esc(fmtWeight(stats.weight)) : ""}</span>
          ${due ? `<span class="order-due ${due.cls}">${esc(due.text)}</span>` : ""}
          ${order.note ? `<div class="order-note">${esc(order.note)}</div>` : ""}
        </div>
        <div class="order-actions">${actions}</div>
      </div>
      <div class="order-progress">
        <div class="progress"><div class="progress-bar" style="width:${progress}%"></div></div>
        <span>${stats.printed} из ${stats.qty}</span>
      </div>
      <div class="order-parts">${partsHtml}</div>
    </div>`;
}

function renderOrders() {
  if (!els.ordersActive || !els.ordersDone) return;
  const active = state.orders
    .filter((order) => order.status === "active")
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const done = state.orders
    .filter((order) => order.status === "done")
    .sort((a, b) => new Date(b.completedAt || b.updatedAt || b.createdAt) - new Date(a.completedAt || a.updatedAt || a.createdAt));

  els.ordersActive.innerHTML = active.length
    ? active.map((order) => orderCardHtml(order, false)).join("")
    : `<p class="order-empty">Активных заказов нет. Создайте заказ кнопкой «Новый заказ» в списке работ.</p>`;
  els.ordersDone.innerHTML = done.length
    ? done.map((order) => orderCardHtml(order, true)).join("")
    : `<p class="order-empty">В архиве пока пусто.</p>`;
}

/* ── Общий список к печати ──────────────────────────────── */

// Одна модель в одном материале и цвете = одна строка, даже если она
// встречается в нескольких заказах. Цвет важен для печати, поэтому
// «белый» и «золотой» Дед Мороз считаются отдельно.
function printGroups() {
  const groups = new Map();
  for (const part of state.parts) {
    if (part.orderId) {
      const order = orderById(part.orderId);
      if (!order || order.status !== "active") continue;
    }
    const nameKey = normalizeKey(part.name) || String(part.name || "").trim().toLowerCase();
    if (!nameKey) continue;
    const key = nameKey + "|" + normalizeKey(part.material) + "|" + normalizeKey(part.color);

    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        name: part.name,
        parts: [],
        orders: new Set(),
        material: part.material || "",
        color: part.color || "",
        photo: "",
        hasPhoto: false,
        photoId: "",
      };
      groups.set(key, group);
    }
    group.parts.push(part);
    if (part.orderId) {
      const order = orderById(part.orderId);
      if (order) group.orders.add(order.title);
    }
    if (!group.photo && part.photo) group.photo = part.photo;
    if (!group.photoId && (part.photo || part.hasPhoto)) {
      group.photoId = part.id;
      group.hasPhoto = true;
    }
  }

  const list = [...groups.values()];
  for (const group of list) {
    group.parts.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    group.qty = group.parts.reduce((sum, part) => sum + clampQty(part.qty), 0);
    group.printed = group.parts.reduce((sum, part) => sum + clampPrinted(part.printedQty, part.qty), 0);
    group.remaining = Math.max(0, group.qty - group.printed);
    // Сколько ещё предстоит напечатать в граммах и минутах — по этой строке
    // видно, сколько времени займёт партия одного цвета.
    group.weightLeft = group.parts.reduce((sum, part) => {
      const left = Math.max(0, clampQty(part.qty) - clampPrinted(part.printedQty, part.qty));
      return sum + clampWeight(part.weight) * left;
    }, 0);
    group.minLeft = group.parts.reduce((sum, part) => {
      const left = Math.max(0, clampQty(part.qty) - clampPrinted(part.printedQty, part.qty));
      return sum + clampPrintMin(part.printMin) * left;
    }, 0);
  }
  return list.sort((a, b) => {
    if ((a.remaining > 0) !== (b.remaining > 0)) return a.remaining > 0 ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), "ru");
  });
}

// Цвет для заголовка пластика: сначала ищем свой пластик, потом словарь
// цветов, а если ничего не нашли — нейтральный серый.
function printPlasticHex(material, color) {
  const plastic = findPlastic(material, color) || plasticCandidates(material, color)[0];
  const plasticHex = plastic && /^#[0-9a-f]{6}$/i.test(plastic.hex || "") ? plastic.hex : "";
  if (plasticHex) return plasticHex;
  const colorKey = normalizeKey(color);
  const palette = state.colors.find((item) => normalizeKey(item.name) === colorKey);
  return palette && /^#[0-9a-f]{6}$/i.test(palette.hex || "") ? palette.hex : "#cbd5e1";
}

// Второй уровень группировки: одинаковый пластик (материал + цвет) — одна
// секция, чтобы белые детали из разных заказов печатались одной партией.
function printSections() {
  const sections = new Map();
  for (const group of printGroups()) {
    const key = normalizeKey(group.material) + "|" + normalizeKey(group.color);
    let section = sections.get(key);
    if (!section) {
      section = {
        key,
        material: group.material || "",
        color: group.color || "",
        hex: printPlasticHex(group.material, group.color),
        groups: [],
      };
      sections.set(key, section);
    }
    section.groups.push(group);
  }

  const list = [...sections.values()];
  for (const section of list) {
    section.groups.sort((a, b) => {
      if ((a.remaining > 0) !== (b.remaining > 0)) return a.remaining > 0 ? -1 : 1;
      return String(a.name).localeCompare(String(b.name), "ru");
    });
    section.models = section.groups.length;
    section.qty = section.groups.reduce((sum, group) => sum + group.qty, 0);
    section.printed = section.groups.reduce((sum, group) => sum + group.printed, 0);
    section.remaining = Math.max(0, section.qty - section.printed);
    section.weightLeft = section.groups.reduce((sum, group) => sum + group.weightLeft, 0);
    section.minLeft = section.groups.reduce((sum, group) => sum + group.minLeft, 0);
  }
  return list.sort((a, b) => {
    if ((a.remaining > 0) !== (b.remaining > 0)) return a.remaining > 0 ? -1 : 1;
    return String(a.material).localeCompare(String(b.material), "ru") ||
      String(a.color).localeCompare(String(b.color), "ru");
  });
}

function printRowHtml(group) {
  const thumb = group.photo
    ? `<img src="${esc(group.photo)}" alt="" loading="lazy" data-photo>`
    : group.hasPhoto
      ? `<button type="button" class="photo-load" data-print-photo="${esc(group.photoId)}" title="Показать фото" aria-label="Показать фото"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-5 4 4 3-3 4 4"/></svg></button>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 17v3h10v-3"/><path d="M12 12v2"/></svg>`;
  const orders = [...group.orders];

  return `
    <div class="print-row${group.remaining > 0 ? "" : " is-done"}" data-print-key="${esc(group.key)}">
      <div class="p-thumb${group.photo || group.hasPhoto ? " has" : ""}">${thumb}</div>
      <div class="print-main">
        <div class="print-title">
          <b>${esc(group.name)}</b>
          <span class="print-left${group.remaining > 0 ? "" : " done"}">${group.remaining > 0 ? group.remaining + " осталось" : "готово"}</span>
        </div>
        <div class="p-meta">
          ${orders.map((title) => `<span class="badge order">${esc(title)}</span>`).join("")}
          <span class="print-counts">${group.qty} шт · ${group.printed} напечатано</span>
        </div>
      </div>
      <div class="p-qty print-qty" aria-label="Напечатано ${group.printed} из ${group.qty}">
        <button type="button" class="step-btn" data-print-step="-1"${group.printed <= 0 ? " disabled" : ""} aria-label="Уменьшить напечатанное">−</button>
        <span class="printed-count"><b>${group.printed}</b> из ${group.qty}</span>
        <button type="button" class="step-btn" data-print-step="1"${group.printed >= group.qty ? " disabled" : ""} aria-label="Увеличить напечатанное">+</button>
      </div>
    </div>`;
}

// Секция одного пластика: заголовок с цветным образцом, прогрессом и
// общим весом/временем оставшихся деталей, ниже — модели этого цвета.
function printSectionHtml(section, visibleGroups) {
  const title = [section.material, section.color].filter(Boolean);
  const titleHtml = title.length
    ? title.map((part, index) => `${index ? '<span class="print-group-sep">·</span>' : ""}<span>${esc(part)}</span>`).join("")
    : `<span>Без пластика</span>`;
  const meta = [
    `${section.models} ${plural(section.models, "модель", "модели", "моделей")}`,
    `${section.qty} ${plural(section.qty, "деталь", "детали", "деталей")}`,
    section.remaining > 0 ? `${section.remaining} осталось` : "готово",
    section.weightLeft > 0 ? "≈ " + fmtWeight(section.weightLeft) : "",
    section.minLeft > 0 ? "≈ " + fmtPrintMin(section.minLeft) : "",
  ].filter(Boolean).join(" · ");
  const pct = section.qty ? Math.round((section.printed / section.qty) * 100) : 0;

  return `
    <section class="print-group${section.remaining > 0 ? "" : " is-done"}" data-print-group="${esc(section.key)}" style="--print-swatch:${esc(section.hex)}">
      <div class="print-group-head">
        <span class="print-group-swatch" aria-hidden="true"></span>
        <span class="print-group-main">
          <span class="print-group-title">${titleHtml}</span>
          <span class="print-group-meta">${esc(meta)}</span>
        </span>
        <span class="print-group-progress" aria-label="Напечатано ${section.printed} из ${section.qty}">
          <span class="print-group-count"><b>${section.printed}</b> из ${section.qty}</span>
          <span class="progress"><span class="progress-bar" style="width:${pct}%"></span></span>
        </span>
      </div>
      <div class="print-group-rows">${visibleGroups.map(printRowHtml).join("")}</div>
    </section>`;
}

function renderPrintList() {
  if (!els.printList) return;
  const sections = printSections();
  const groups = sections.reduce((list, section) => list.concat(section.groups), []);
  const visible = sections
    .map((section) => ({
      section,
      groups: state.printShowDone ? section.groups : section.groups.filter((group) => group.remaining > 0),
    }))
    .filter((entry) => entry.groups.length);
  const totalQty = groups.reduce((sum, group) => sum + group.qty, 0);
  const printed = groups.reduce((sum, group) => sum + group.printed, 0);
  const remaining = Math.max(0, totalQty - printed);
  const pending = groups.filter((group) => group.remaining > 0).length;
  const pendingSections = sections.filter((section) => section.remaining > 0).length;

  if (els.printCount) {
    els.printCount.textContent = pending
      ? pendingSections + " " + plural(pendingSections, "пластик", "пластика", "пластиков") + " · " +
        pending + " " + plural(pending, "модель", "модели", "моделей") + " · " +
        remaining + " " + plural(remaining, "деталь", "детали", "деталей") + " осталось"
      : sections.length ? "Всё напечатано" : "Список пуст";
  }
  if (els.printProgress) {
    els.printProgress.textContent = groups.length ? "Напечатано " + printed + " из " + totalQty : "";
  }
  if (els.printShowDone) els.printShowDone.checked = state.printShowDone;

  els.printList.innerHTML = visible.length
    ? `<div class="print-groups">${visible.map((entry) => printSectionHtml(entry.section, entry.groups)).join("")}</div>`
    : `<div class="empty print-empty">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 17v3h10v-3"/><path d="M9 20h6"/><path d="M12 12v2"/>
        </svg>
        <h3>${sections.length ? "Всё напечатано" : "Пока нечего печатать"}</h3>
        <p>${sections.length
          ? "Готовые работы убраны из общего списка. Включите «Показывать напечатанные», чтобы они остались на виду."
          : "Добавьте детали в работу или в активный заказ — они появятся здесь, сгруппированные по пластику и цвету."}</p>
      </div>`;
}

function changeGroupPrinted(key, delta) {
  const group = printGroups().find((item) => item.key === key);
  if (!group) return;
  if (delta > 0) {
    const target = group.parts.find((part) => clampPrinted(part.printedQty, part.qty) < clampQty(part.qty));
    if (target) changePrinted(target.id, 1);
  } else if (delta < 0) {
    const target = [...group.parts].reverse().find((part) => clampPrinted(part.printedQty, part.qty) > 0);
    if (target) changePrinted(target.id, -1);
  }
}

function renderPlastics() {
  if (!els.plasticsList) return;
  const list = [...state.plastics].sort((a, b) =>
    String(a.name).localeCompare(String(b.name), "ru") || String(a.color).localeCompare(String(b.color), "ru")
  );
  els.plasticsList.innerHTML = list.length
    ? list.map((plastic) => {
      const title = [plastic.name, plastic.color].filter(Boolean).join(" · ");
      const meta = [plastic.manufacturer, plastic.note].filter(Boolean).join(" · ");
      // Фото вместо цветового кружка — так пластик легче узнать в карточке товара.
      const swatch = plastic.photo
        ? `<img class="plastic-thumb" src="${esc(plastic.photo)}" alt="" loading="lazy" data-plastic-photo>`
        : plastic.hasPhoto
          ? `<button type="button" class="plastic-photo-btn" data-load-plastic-photo title="Показать фото" aria-label="Показать фото"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-5 4 4 3-3 4 4"/></svg></button>`
          : `<span class="plastic-dot" style="background:${esc(plastic.hex || "#cbd5e1")}"></span>`;
      return `
        <div class="archive-item plastic-item" data-plastic-id="${esc(plastic.id)}">
          ${swatch}
          <div class="plastic-main">
            <b>${esc(title)}</b>
            <span>${esc(meta || "без производителя")}</span>
          </div>
          ${plastic.price > 0 ? `<div class="plastic-price"><b>${esc(fmtMoney(plastic.price))}</b><span>цена</span></div>` : ""}
          ${plastic.link ? `<a class="plastic-link" href="${esc(plastic.link)}" target="_blank" rel="noopener noreferrer">Купить ↗</a>` : ""}
          <div class="archive-item-actions">
            <button type="button" class="icon-btn" data-plastic-edit aria-label="Изменить ${esc(title)}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>
            </button>
            <button type="button" class="icon-btn danger" data-plastic-delete aria-label="Удалить ${esc(title)}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/></svg>
            </button>
          </div>
        </div>`;
    }).join("")
    : `<p class="archive-empty">Пластиков пока нет. Добавьте первый — материал, цвет и цену.</p>`;
  hydratePlasticPhotos();
}

// Фото пластиков хранятся в базе кусками — подтягиваем лениво, как у моделей.
let plasticPhotosLoading = false;

async function hydratePlasticPhotos() {
  if (plasticPhotosLoading) return;
  const pending = state.plastics.filter((plastic) => plastic.hasPhoto && !plastic.photo);
  if (!pending.length) return;
  plasticPhotosLoading = true;
  try {
    for (const plastic of pending) {
      const photo = await loadPlasticPhoto(plastic.id);
      if (photo) plastic.photo = photo;
      else plastic.hasPhoto = false;
    }
  } finally {
    plasticPhotosLoading = false;
  }
  renderPlastics();
}

// Старые записи словаря хранили одно поле word — приводим их к паре.
function normalizeDictionaryItem(item) {
  const heard = String(item && (item.heard || item.word) || "").trim();
  const written = String(item && (item.written || item.word) || "").trim();
  return { id: item.id, heard, written, createdAt: item.createdAt };
}

function dictionaryRuleRx(heard) {
  const words = String(heard || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[её]/gi, "[её]"));
  if (!words.length) return null;
  // Без lookbehind: его нет в Safari до 16.4, а приложение должно работать на старых iPhone.
  return new RegExp(`(^|[^${CYR}a-z0-9])${words.join("\\s+")}(?![${CYR}a-z0-9])`, "giu");
}

// Заменяем то, что услышал распознаватель, на то, что записал пользователь.
// Длинные фразы идут первыми, чтобы «пла силк» не съелось коротким «пла».
function applyDictionaryRules(text) {
  let result = String(text || "");
  const rules = [...state.dictionary]
    .filter((rule) => rule.heard && rule.written)
    .sort((a, b) => String(b.heard).length - String(a.heard).length);
  for (const rule of rules) {
    const rx = dictionaryRuleRx(rule.heard);
    if (!rx) continue;
    result = result.replace(rx, (match, prefix) => prefix + rule.written);
  }
  return result;
}

function upsertDictionary(item) {
  if (!item || !item.id) return;
  const key = normalizeKey(item.heard);
  const index = state.dictionary.findIndex(
    (entry) => entry.id === item.id || (key && normalizeKey(entry.heard) === key)
  );
  if (index >= 0) state.dictionary[index] = { ...state.dictionary[index], ...item };
  else state.dictionary.push(item);
}

function dictionaryLabel(item) {
  return String(item.heard) + " → " + String(item.written);
}

function renderDictionary() {
  if (!els.dictionaryList) return;
  const list = [...state.dictionary].sort((a, b) => String(a.heard).localeCompare(String(b.heard), "ru"));
  if (!list.length) {
    els.dictionaryList.innerHTML = `<p class="archive-empty">Словарь пуст. Добавьте пару: что слышит распознаватель и что нужно записать.</p>`;
    return;
  }
  els.dictionaryList.innerHTML =
    `<div class="dictionary-row dictionary-row-head" aria-hidden="true">
       <span>Как слышит</span><span></span><span>Как писать</span><span></span>
     </div>` +
    list.map((item) => `
      <div class="dictionary-row" data-dictionary-id="${esc(item.id)}">
        <span class="dictionary-heard">${esc(item.heard)}</span>
        <span class="dictionary-arrow" aria-hidden="true">→</span>
        <span class="dictionary-written">${esc(item.written)}</span>
        <button type="button" class="dict-remove" data-dictionary-delete aria-label="Удалить ${esc(dictionaryLabel(item))}">×</button>
      </div>`).join("");
}

async function addDictionaryRule(event) {
  event.preventDefault();
  const heard = els.dHeard.value.replace(/\s+/g, " ").trim();
  const written = els.dWritten.value.replace(/\s+/g, " ").trim();
  if (!heard) { els.dHeard.focus(); return; }
  if (!written) { els.dWritten.focus(); return; }

  setSync("saving");
  try {
    const data = await api("/dictionary", {
      method: "POST",
      body: JSON.stringify({ heard, written }),
    });
    if (data && data.rule) {
      upsertDictionary(data.rule);
      persistCache();
      renderDictionary();
      renderTabs();
      els.dHeard.value = "";
      els.dWritten.value = "";
      toast(data.updated ? "Правило обновлено" : "Правило добавлено");
    }
  } catch (error) {
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  } finally {
    setSync("ok");
    els.dHeard.focus();
  }
}

async function removeDictionaryRule(id) {
  const item = state.dictionary.find((entry) => entry.id === id);
  if (!item) return;
  setSync("saving");
  try {
    await api("/dictionary/" + encodeURIComponent(id), { method: "DELETE" });
    state.dictionary = state.dictionary.filter((entry) => entry.id !== id);
    persistCache();
    renderDictionary();
    renderTabs();
    toast("Правило удалено");
  } catch (error) {
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  } finally {
    setSync("ok");
  }
}

/* ── Работа с формой добавления ──────────────────────────── */

let plasticChoiceSig = "";

function renderPlasticChoice(candidates) {
  if (!els.plasticChoice) return;
  const list = candidates || [];
  if (!list.length) {
    if (!els.plasticChoice.hidden) {
      els.plasticChoice.hidden = true;
      els.plasticChoice.innerHTML = "";
    }
    plasticChoiceSig = "";
    return;
  }

  const sig = list.map((plastic) => plastic.id).join("|");
  if (sig === plasticChoiceSig && !els.plasticChoice.hidden) return;
  plasticChoiceSig = sig;
  els.plasticChoice.hidden = false;
  els.plasticChoice.innerHTML =
    `<span class="plastic-choice-label">Какой пластик?</span>` +
    list.map((plastic) => `
      <button type="button" class="plastic-choice-item" data-plastic-choice="${esc(plastic.id)}">
        <b>${esc(plastic.name)}</b>
        ${plastic.color ? `<span>${esc(plastic.color)}</span>` : ""}
        ${plastic.manufacturer ? `<em>${esc(plastic.manufacturer)}</em>` : ""}
      </button>`).join("");
}

// Если из диктовки понятен материал и/или цвет, подставляем единственный
// подходящий пластик. Если подходящих несколько — показываем выбор.
function applyPlasticSuggestion(parsed) {
  if (!els.plasticChoice || !els.fMaterial || !els.fColor) return;
  const autoMaterial = els.fMaterial.dataset.auto !== "0";
  const autoColor = els.fColor.dataset.auto !== "0";
  if (!autoMaterial || !autoColor) {
    renderPlasticChoice([]);
    return;
  }

  const candidates = plasticCandidates(parsed.material, parsed.color);
  if (candidates.length === 1) {
    const plastic = candidates[0];
    els.fMaterial.value = plastic.name || parsed.material;
    els.fColor.value = plastic.color || parsed.color;
    renderPlasticChoice([]);
    return;
  }
  renderPlasticChoice(candidates.length > 1 ? candidates : []);
}

function syncParsedFields() {
  const raw = els.quickInput.value;
  const parsed = parsePhrase(raw);

  if (els.fQty.dataset.auto !== "0") els.fQty.value = parsed.qty;
  if (els.fPrice && els.fPrice.dataset.auto !== "0") {
    els.fPrice.value = parsed.price > 0 ? String(parsed.price) : "";
  }
  if (els.fMaterial.dataset.auto !== "0") els.fMaterial.value = parsed.material;
  if (els.fColor.dataset.auto !== "0") els.fColor.value = parsed.color;
  if (els.fPriority.dataset.auto !== "0") els.fPriority.value = parsed.priority;
  if (els.fLink && els.fLink.dataset.auto !== "0") els.fLink.value = parsed.link || "";
  if (els.fWeight && els.fWeight.dataset.auto !== "0") {
    els.fWeight.value = parsed.weight > 0 ? String(parsed.weight) : "";
  }
  if (els.fPrint && els.fPrint.dataset.auto !== "0") {
    els.fPrint.value = parsed.printMin > 0 ? String(parsed.printMin) : "";
  }

  applyPlasticSuggestion(parsed);

  const chips = [];
  if (parsed.modelName) chips.push(parsed.modelName);
  if (parsed.qty > 1) chips.push(parsed.qty + " шт");
  const materialValue = els.fMaterial.value.trim();
  const colorValue = els.fColor.value.trim();
  if (materialValue) chips.push(materialValue);
  if (colorValue) chips.push(colorValue);
  if (parsed.weight > 0) chips.push(fmtWeight(parsed.weight));
  if (parsed.printMin > 0) chips.push(fmtPrintMin(parsed.printMin));
  if (parsed.price > 0) {
    const total = parsed.price * parsed.qty;
    chips.push(
      parsed.qty > 1
        ? parsed.qty + " × " + fmtMoney(parsed.price) + " = " + fmtMoney(total)
        : fmtMoney(parsed.price) + " за шт"
    );
  }
  if (parsed.priority !== "normal") chips.push(PRIORITY[parsed.priority].label);

  els.preview.innerHTML = chips.map((chip) => `<span class="chip">${esc(chip)}</span>`).join("");
  els.preview.hidden = chips.length === 0;

  // Фото модели из архива переезжает в карточку детали: если в поле узнана
  // модель с фото — показываем его, если модель сменилась/стёрлась — убираем.
  const recognized = parsed.modelId ? state.models.find((model) => model.id === parsed.modelId) : null;
  if (recognized) {
    // Своё фото не трогаем; фото другой модели заменяем.
    if (!pendingPhotoSource || pendingPhotoSource === recognized.id) {
      if (recognized.photo) {
        setPendingPhoto(recognized.photo, recognized.id);
      } else if (recognized.hasPhoto && !state.pendingPhoto) {
        loadModelPhoto(recognized.id).then((photo) => {
          // Пока фото ехало, модель в поле могла смениться — проверяем ещё раз.
          if (photo && parsePhrase(els.quickInput.value).modelId === recognized.id && !state.pendingPhoto) {
            setPendingPhoto(photo, recognized.id);
          }
        });
      }
    }
  } else if (pendingPhotoSource && !state.pendingPhoto) {
    pendingPhotoSource = "";
  } else if (pendingPhotoSource && state.pendingPhoto) {
    // В поле уже не та модель, а фото висит от старой — убираем.
    setPendingPhoto("");
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// После добавления детали пополняем пластики: пара «материал + цвет»
// создаётся, если её ещё нет. Модель с таким названием сервер создаёт сам
// вместе с деталью, поэтому здесь её не дублируем.
async function syncPartArchives(part) {
  if (!state.key) return;
  const tasks = [];

  const plasticExists = Boolean(findPlastic(part.material, part.color));
  if (!plasticExists && part.material) {
    const palette = state.colors.find(
      (color) => normalizeKey(color.name) === normalizeKey(part.color)
    );
    tasks.push(
      api("/plastics", {
        method: "POST",
        body: JSON.stringify({
          name: part.material,
          color: part.color,
          hex: palette ? palette.hex : "",
        }),
      })
        .then((data) => {
          if (!data || !data.plastic) return;
          upsertPlastic(data.plastic);
          persistCache();
          renderPlastics();
          renderTabs();
        })
        .catch(() => {})
    );
  }

  if (tasks.length) await Promise.allSettled(tasks);
}

async function addPart() {
  if (state.busy) return;
  const raw = els.quickInput.value.trim();
  if (!raw) {
    toast("Напишите или продиктуйте название детали");
    els.quickInput.focus();
    return;
  }

  const parsed = parsePhrase(raw);
  const photo = state.pendingPhoto;
  const partId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(16).slice(2);
  const typedMaterial = els.fMaterial.value.trim();
  const typedColor = els.fColor.value.trim();
  const plastic = findPlastic(typedMaterial, typedColor);
  const payload = {
    id: partId,
    name: parsed.name || raw,
    qty: clampQty(els.fQty.value),
    printedQty: 0,
    // Если такой пластик уже есть, берём его написание, чтобы не плодить дубли.
    material: plastic ? plastic.name : typedMaterial,
    color: plastic ? plastic.color || typedColor : typedColor,
    priority: els.fPriority.value,
    status: "needed",
    link: els.fLink.value.trim(),
    note: els.fNote.value.trim(),
    price: clampPrice(els.fPrice ? els.fPrice.value : 0),
    orderId: els.fOrder ? els.fOrder.value : "",
    weight: clampWeight(els.fWeight ? els.fWeight.value : 0),
    printMin: clampPrintMin(els.fPrint ? els.fPrint.value : 0),
  };
  // Фото-ссылка из «По ссылке» уходит сразу вместе с деталью, без побитовой загрузки.
  if (photo && /^https?:\/\//i.test(photo)) payload.photo = photo;

  state.busy = true;
  els.addBtn.disabled = true;
  setSync("saving");
  try {
    let data = null;
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      try {
        data = await api("/parts", { method: "POST", body: JSON.stringify(payload), timeout: 30000 });
      } catch (error) {
        if (error.status) throw error;
        if (attempt < 2) {
          await sleep(500 + attempt * 700);
          continue;
        }
        // Связь могла оборваться уже после сохранения: проверяем, есть ли деталь.
        await refresh({ quiet: true });
        const saved = state.parts.find((part) => part.id === partId);
        if (saved) data = { part: saved };
        else throw error;
      }
    }
    const part = data.part;
    if (!state.parts.some((item) => item.id === part.id)) state.parts.unshift(part);
    if (payload.color) rememberColor(payload.color);
    void syncPartArchives(part);
    if (photo) queuePhotoUpload(part, photo);
    state.lastSync = new Date();
    persistCache();
    resetAddForm();
    render();
    // Сервер уже создал одноимённую модель — обновляем счётчик и архив.
    void refresh({ quiet: true });
    setSync("ok");
    toast("Добавлено: " + payload.name + (photo ? " (фото загружается)" : ""));
    vibrate(12);
    els.quickInput.focus();
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else if (error.name === "AbortError") toast("Сервер не ответил. Проверьте связь и повторите.", true);
    else toast(error.message, true);
  } finally {
    state.busy = false;
    els.addBtn.disabled = false;
  }
}

function resetAddForm() {
  els.quickInput.value = "";
  els.fQty.value = 1;
  if (els.fPrice) els.fPrice.value = "";
  els.fMaterial.value = "";
  els.fColor.value = "";
  els.fPriority.value = "normal";
  if (els.fOrder) els.fOrder.value = "";
  els.fLink.value = "";
  els.fNote.value = "";
  if (els.fWeight) els.fWeight.value = "";
  if (els.fPrint) els.fPrint.value = "";
  setPendingPhoto("");
  els.preview.innerHTML = "";
  els.preview.hidden = true;
  renderPlasticChoice([]);
  for (const field of [els.fQty, els.fPrice, els.fMaterial, els.fColor, els.fPriority, els.fLink, els.fWeight, els.fPrint]) {
    if (field) field.dataset.auto = "1";
  }
}

async function compressImage(file) {
  const image = await loadImage(file);
  let maxSide = 1000;
  let data = "";

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0, width, height);
    data = canvas.toDataURL("image/jpeg", 0.72);
    if (data.length <= 480_000) break;
    maxSide = Math.round(maxSide * 0.78);
  }

  if (data.length > MAX_PHOTO_CHARS) throw new Error("Фото слишком большое");
  return data;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Не удалось прочитать изображение")); };
    image.src = url;
  });
}

/* ── «Из ссылки»: название, фото, вес и время печати с сайта модели ── */

async function pickPhoto(file, target) {
  if (!file) return;
  if (!file.type.startsWith("image/")) { toast("Выберите изображение", true); return; }
  try {
    const data = await compressImage(file);
    if (target === "add") {
      // Своё фото: перекрывает модельное, ввод текста его не заменит.
      setPendingPhoto(data, "user");
    } else {
      state.editPhoto = data;
      renderEditPhoto();
    }
  } catch (error) {
    toast(error.message || "Не удалось обработать фото", true);
  }
}

/* ── Фото по прямой ссылке ───────────────────────────────── */

// «По ссылке»: https://… кладём в pendingPhoto / editPhoto как есть —
// сервер хранит ссылку целиком, побитовая загрузка не нужна.
function pickPhotoByUrl(target) {
  const url = prompt("Вставьте ссылку на картинку (https://…)");
  const clean = String(url || "").trim();
  if (!clean) return;
  if (!/^https?:\/\//i.test(clean)) { toast("Нужна ссылка, начинающаяся с http", true); return; }
  if (target === "edit") {
    state.editPhoto = clean;
    renderEditPhoto();
  } else {
    // Своё фото: перекрывает модельное, ввод текста его не заменит.
    setPendingPhoto(clean, "user");
  }
  toast("Фото добавлено по ссылке");
}

/* ── Статусы и редактирование ────────────────────────────── */

function replacePart(part) {
  const index = state.parts.findIndex((item) => item.id === part.id);
  const old = index >= 0 ? state.parts[index] : null;
  if (old && old.photo && part.hasPhoto) part.photo = old.photo;
  if (index >= 0) state.parts[index] = part;
  else state.parts.unshift(part);
}

async function changeStatus(id, status) {
  const part = state.parts.find((item) => item.id === id);
  if (!part || part.status === status || !STATUS[status]) return;

  const previousStatus = part.status;
  const previousPrinted = part.printedQty;
  const previousPrintedAt = part.printedAt;
  part.status = status;
  if (status === "done") {
    part.printedQty = clampQty(part.qty);
    part.printedAt = part.printedAt || new Date().toISOString();
  } else if (previousStatus === "done") {
    part.printedQty = 0;
    part.printedAt = null;
  }
  render();

  try {
    const data = await api("/parts/" + encodeURIComponent(id), {
      method: "PATCH",
      retries: 1,
      body: JSON.stringify({ status }),
    });
    replacePart(data.part);
    state.lastSync = new Date();
    persistCache();
    render();
    setSync("ok");
    toast(part.name + " — " + STATUS[status].label.toLowerCase());
    vibrate(8);
  } catch (error) {
    part.status = previousStatus;
    part.printedQty = previousPrinted;
    part.printedAt = previousPrintedAt;
    persistCache();
    render();
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

function changePrinted(id, delta) {
  const part = state.parts.find((item) => item.id === id);
  if (!part) return;
  const qty = clampQty(part.qty);
  const current = clampPrinted(part.printedQty, qty);
  const next = Math.max(0, Math.min(qty, current + delta));
  if (next === current) return;

  part.printedQty = next;
  if (next >= qty) {
    part.status = "done";
    part.printedAt = part.printedAt || new Date().toISOString();
  } else if (part.status === "done") {
    part.status = next > 0 ? "printing" : "needed";
    part.printedAt = null;
  }
  persistCache();
  render();
  vibrate(6);

  clearTimeout(printedTimers.get(id));
  printedTimers.set(id, setTimeout(() => savePrinted(id, next), 320));
}

async function savePrinted(id, value) {
  printedTimers.delete(id);
  const part = state.parts.find((item) => item.id === id);
  if (!part || clampPrinted(part.printedQty, part.qty) !== value) return;

  try {
    const data = await api("/parts/" + encodeURIComponent(id), {
      method: "PATCH",
      retries: 1,
      body: JSON.stringify({ printedQty: value }),
    });
    if (clampPrinted(part.printedQty, part.qty) !== value) return;
    replacePart(data.part);
    state.lastSync = new Date();
    persistCache();
    render();
    setSync("ok");
  } catch (error) {
    if (error.status === 401) showLogin();
    else {
      toast(error.message, true);
      refresh({ quiet: true });
    }
  }
}

async function openEdit(id) {
  const part = state.parts.find((item) => item.id === id);
  if (!part) return;

  state.editingId = id;
  state.editPhoto = part.photo || "";
  state.editKeepPhoto = Boolean(part.hasPhoto && !part.photo);
  els.eName.value = part.name;
  els.eQty.value = part.qty;
  if (els.ePrinted) {
    els.ePrinted.max = String(clampQty(part.qty));
    els.ePrinted.value = clampPrinted(part.printedQty, part.qty);
  }
  if (els.eOrder) {
    els.eOrder.innerHTML = orderOptionsHtml({ selected: part.orderId || "", keepOrderId: part.orderId || "" });
    els.eOrder.value = part.orderId || "";
  }
  if (els.ePrice) els.ePrice.value = clampPrice(part.price) > 0 ? String(clampPrice(part.price)) : "";
  if (els.eWeight) els.eWeight.value = clampWeight(part.weight) > 0 ? String(clampWeight(part.weight)) : "";
  if (els.ePrint) els.ePrint.value = clampPrintMin(part.printMin) > 0 ? String(clampPrintMin(part.printMin)) : "";
  updateEditTotal();
  updateEditPrinted();
  els.eMaterial.value = part.material || "";
  els.eColor.value = part.color || "";
  els.ePriority.value = part.priority || "normal";
  els.eStatus.value = part.status || "needed";
  els.eLink.value = part.link || "";
  els.eNote.value = part.note || "";
  els.eMeta.textContent = "Добавлено " + fmtDate(part.createdAt) + (part.printedAt ? " · напечатано " + fmtDate(part.printedAt) : "");
  renderEditPhoto();

  els.modal.hidden = false;
  document.body.style.overflow = "hidden";
  setTimeout(() => els.eName.focus(), 50);

  if (state.editKeepPhoto) {
    try {
      const photo = await fetchPhoto(id);
      if (state.editingId === id) {
        state.editPhoto = photo;
        state.editKeepPhoto = false;
        renderEditPhoto();
      }
    } catch {}
  }
}

function updateEditTotal() {
  if (!els.eTotal) return;
  const price = clampPrice(els.ePrice ? els.ePrice.value : 0);
  const qty = clampQty(els.eQty ? els.eQty.value : 1);
  els.eTotal.textContent = price > 0 ? fmtMoney(price * qty) : "0 ₽";
}

function updateEditPrinted() {
  if (!els.ePrinted) return;
  const qty = clampQty(els.eQty ? els.eQty.value : 1);
  els.ePrinted.max = String(qty);
  if (els.ePrintedOf) els.ePrintedOf.textContent = "из " + qty;
}

function renderEditPhoto() {
  if (state.editPhoto) {
    els.editPhoto.innerHTML = `
      <div class="photo-box">
        <img src="${esc(state.editPhoto)}" alt="Фото детали" data-edit-photo>
        <div class="photo-actions">
          <button type="button" class="ghost" data-photo-change>Заменить фото</button>
          <button type="button" class="ghost" data-photo-url>По ссылке</button>
          <button type="button" class="ghost danger" data-photo-remove>Удалить фото</button>
        </div>
      </div>
      <input type="file" id="edit-photo-input" accept="image/*" hidden>`;
  } else if (state.editKeepPhoto) {
    els.editPhoto.innerHTML = `
      <div class="photo-box">
        <span class="badge">Фото есть</span>
        <div class="photo-actions">
          <button type="button" class="ghost" data-photo-change>Заменить фото</button>
          <button type="button" class="ghost" data-photo-url>По ссылке</button>
          <button type="button" class="ghost danger" data-photo-remove>Удалить фото</button>
        </div>
      </div>
      <input type="file" id="edit-photo-input" accept="image/*" hidden>`;
  } else {
    els.editPhoto.innerHTML = `
      <div class="photo-box">
        <span class="badge">Без фото</span>
        <div class="photo-actions">
          <button type="button" class="ghost" data-photo-change>Добавить фото</button>
          <button type="button" class="ghost" data-photo-url>По ссылке</button>
        </div>
      </div>
      <input type="file" id="edit-photo-input" accept="image/*" hidden>`;
  }

  const input = $("#edit-photo-input", els.editPhoto);
  $("[data-photo-change]", els.editPhoto)?.addEventListener("click", () => input.click());
  $("[data-photo-url]", els.editPhoto)?.addEventListener("click", () => pickPhotoByUrl("edit"));
  $("[data-photo-remove]", els.editPhoto)?.addEventListener("click", () => {
    state.editPhoto = "";
    state.editKeepPhoto = false;
    renderEditPhoto();
  });
  input?.addEventListener("change", (event) => {
    pickPhoto(event.target.files[0], "edit");
    event.target.value = "";
  });
  $("[data-edit-photo]", els.editPhoto)?.addEventListener("click", (event) => {
    openLightbox(event.target.src);
  });
}

function closeModal() {
  els.modal.hidden = true;
  state.editingId = null;
  state.editPhoto = "";
  state.editKeepPhoto = false;
  document.body.style.overflow = els.login.hidden ? "" : "hidden";
}

async function saveEdit(event) {
  event.preventDefault();
  const id = state.editingId;
  if (!id) return;

  const current = state.parts.find((part) => part.id === id);
  const newPhoto = state.editPhoto;
  const photoChanged = Boolean(newPhoto) && newPhoto !== (current && current.photo ? current.photo : "");
  const qty = clampQty(els.eQty.value);
  const payload = {
    name: els.eName.value.trim(),
    qty,
    printedQty: clampPrinted(els.ePrinted ? els.ePrinted.value : 0, qty),
    material: els.eMaterial.value.trim(),
    color: els.eColor.value.trim(),
    priority: els.ePriority.value,
    status: els.eStatus.value,
    link: els.eLink.value.trim(),
    note: els.eNote.value.trim(),
    price: clampPrice(els.ePrice ? els.ePrice.value : 0),
    orderId: els.eOrder ? els.eOrder.value : "",
    weight: clampWeight(els.eWeight ? els.eWeight.value : 0),
    printMin: clampPrintMin(els.ePrint ? els.ePrint.value : 0),
  };
  if (!newPhoto && !state.editKeepPhoto) payload.photo = "";
  // Фото-ссылка уходит прямо в PATCH без побитовой загрузки.
  else if (newPhoto && /^https?:\/\//i.test(newPhoto)) payload.photo = newPhoto;
  if (!payload.name) { toast("Укажите название", true); els.eName.focus(); return; }

  setSync("saving");
  try {
    const data = await api("/parts/" + encodeURIComponent(id), {
      method: "PATCH",
      retries: 1,
      timeout: 30000,
      body: JSON.stringify(payload),
    });
    const part = data.part;
    replacePart(part);
    if (payload.color) rememberColor(payload.color);
    if (photoChanged && !/^https?:\/\//i.test(newPhoto)) {
      queuePhotoUpload(part, newPhoto, {
        photo: (current && current.photo) || "",
        hasPhoto: Boolean(current && current.hasPhoto),
      });
    }
    state.lastSync = new Date();
    persistCache();
    closeModal();
    render();
    setSync("ok");
    toast("Сохранено");
    vibrate(8);
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

async function deletePart() {
  const id = state.editingId;
  const part = state.parts.find((item) => item.id === id);
  if (!id || !part) return;
  if (!confirm("Удалить «" + part.name + "»? Это действие нельзя отменить.")) return;

  try {
    await api("/parts/" + encodeURIComponent(id), { method: "DELETE", retries: 1 });
    state.parts = state.parts.filter((item) => item.id !== id);
    state.selected.delete(id);
    persistCache();
    closeModal();
    render();
    toast("Удалено");
  } catch (error) {
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

/* ── Выделение и массовые действия ───────────────────────── */

function updateBulkBar() {
  const count = state.selected.size;
  els.bulkbar.hidden = count === 0;
  els.bulkCount.textContent = "Выбрано " + count;
}

async function bulkAction(action) {
  if (action === "clear") {
    state.selected.clear();
    render();
    return;
  }
  if (action === "order") {
    openBulkOrder();
    return;
  }

  const ids = [...state.selected];
  if (!ids.length) return;
  if (action === "delete" && !confirm("Удалить выбранные детали (" + ids.length + " шт.)?")) return;

  const body = action === "delete" ? { ids, delete: true } : { ids, status: action };
  setSync("saving");
  try {
    await api("/bulk", { method: "POST", retries: 1, timeout: 30000, body: JSON.stringify(body) });

    if (action === "delete") {
      state.parts = state.parts.filter((part) => !ids.includes(part.id));
    } else {
      const now = new Date().toISOString();
      for (const part of state.parts) {
        if (!ids.includes(part.id)) continue;
        part.status = action;
        part.printedQty = action === "done" ? clampQty(part.qty) : 0;
        part.printedAt = action === "done" ? part.printedAt || now : null;
        part.updatedAt = now;
      }
    }

    state.selected.clear();
    state.lastSync = new Date();
    persistCache();
    render();
    setSync("ok");
    toast(action === "delete" ? "Удалено" : "Статус обновлён");
    refresh({ quiet: true });
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

/* ── Вход ────────────────────────────────────────────────── */

// Массовая сборка выбранных деталей в заказ (новый или существующий).
function openBulkOrder() {
  if (!els.bulkOrderModal) return;
  const ids = [...state.selected];
  if (!ids.length) return;
  els.bulkOrderCount.textContent = "Выбрано деталей: " + ids.length;
  const active = state.orders.filter((order) => order.status === "active");
  els.bulkOrderExisting.innerHTML = active.length
    ? [`<option value="">— выберите заказ —</option>`]
        .concat(active.map((order) => `<option value="${esc(order.id)}">${esc(order.title)}</option>`))
        .join("")
    : `<option value="">Активных заказов нет</option>`;
  els.bulkOrderNew.value = "";
  els.bulkOrderDue.value = "";
  els.bulkOrderModal.hidden = false;
  els.bulkOrderNew.focus();
}

function closeBulkOrder() {
  if (els.bulkOrderModal) els.bulkOrderModal.hidden = true;
}

async function submitBulkOrder(event) {
  event.preventDefault();
  const ids = [...state.selected];
  if (!ids.length) { closeBulkOrder(); return; }

  const title = els.bulkOrderNew.value.trim();
  let orderId = els.bulkOrderExisting.value;
  const due = els.bulkOrderDue.value;

  setSync("saving");
  try {
    if (title) {
      const data = await api("/orders", {
        method: "POST",
        body: JSON.stringify({ title, dueDate: due }),
      });
      if (data && data.order) {
        upsertOrder(data.order);
        orderId = data.order.id;
      }
    } else if (orderId && due) {
      await api("/orders/" + encodeURIComponent(orderId), {
        method: "PATCH",
        body: JSON.stringify({ dueDate: due }),
      });
    } else if (!orderId) {
      toast("Введите название нового заказа или выберите существующий", true);
      setSync("ok");
      return;
    }

    await api("/bulk", {
      method: "POST",
      retries: 1,
      timeout: 30000,
      body: JSON.stringify({ ids, orderId }),
    });

    const now = new Date().toISOString();
    for (const part of state.parts) {
      if (!ids.includes(part.id)) continue;
      part.orderId = orderId;
      part.updatedAt = now;
    }
    state.selected.clear();
    state.lastSync = new Date();
    persistCache();
    closeBulkOrder();
    render();
    setSync("ok");
    toast("Собрано в заказ: " + (orderTitle(orderId) || "без названия"));
    refresh({ quiet: true });
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

function showLogin(force = false) {
  els.login.hidden = false;
  els.loginError.hidden = true;
  els.keyInput.value = "";
  els.loginCancel.hidden = force || !state.key;
  document.body.style.overflow = "hidden";
  setTimeout(() => els.keyInput.focus(), 60);
}

function hideLogin() {
  els.login.hidden = true;
  document.body.style.overflow = els.modal.hidden ? "" : "hidden";
}

async function submitLogin(event) {
  event.preventDefault();
  const key = els.keyInput.value.trim();
  if (!key) return;

  els.loginError.hidden = true;
  els.loginSubmit.disabled = true;
  els.loginSubmit.textContent = "Проверяем…";

  try {
    const data = await api("/parts", { key, retries: 1, timeout: 25000 });

    state.key = key;
    localStorage.setItem(LS_KEY, key);
    state.parts = Array.isArray(data.parts) ? data.parts : [];
    if (Array.isArray(data.models)) state.models = data.models;
    if (Array.isArray(data.colors)) state.colors = data.colors;
    if (Array.isArray(data.orders)) state.orders = data.orders;
    if (Array.isArray(data.plastics)) state.plastics = data.plastics;
    if (Array.isArray(data.dictionary)) state.dictionary = data.dictionary.map(normalizeDictionaryItem);
    applyModelsToParts();
    state.lastSync = new Date();
    persistCache();
    hideLogin();
    render();
    renderArchive();
    renderDatalists();
    setSync("ok");
    toast("Готово, таблица загружена");
  } catch (error) {
    if (error && error.status === 401) {
      els.loginError.textContent = "Неверный ключ. Проверьте и попробуйте ещё раз.";
    } else {
      els.loginError.textContent = "Нет связи с сервером. Проверьте интернет и адрес.";
    }
    els.loginError.hidden = false;
  } finally {
    els.loginSubmit.disabled = false;
    els.loginSubmit.textContent = "Войти";
  }
}

function logout() {
  localStorage.removeItem(LS_KEY);
  localStorage.removeItem(LS_CACHE);
  state.key = "";
  state.parts = [];
  state.orders = [];
  state.plastics = [];
  state.selected.clear();
  render();
  showLogin(true);
}

/* ── Экспорт и импорт ────────────────────────────────────── */

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
}

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function exportCsv() {
  if (!state.parts.length) { toast("Список пуст"); return; }
  const rows = [["Название", "Заказ", "Срок заказа", "Количество", "Напечатано", "Цена за шт", "Сумма", "Материал", "Цвет", "Вес, г", "Печать, мин", "Приоритет", "Статус", "Ссылка", "Заметка", "Добавлено", "Дата печати"]];
  const sorted = [...state.parts].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  for (const part of sorted) {
    const order = part.orderId ? state.orders.find((item) => item.id === part.orderId) : null;
    rows.push([
      part.name,
      part.orderId ? orderTitle(part.orderId) : "",
      order && order.dueDate ? order.dueDate : "",
      part.qty,
      clampPrinted(part.printedQty, part.qty),
      clampPrice(part.price),
      totalOf(part),
      part.material,
      part.color,
      clampWeight(part.weight) || "",
      clampPrintMin(part.printMin) || "",
      PRIORITY[part.priority]?.label || part.priority,
      STATUS[part.status]?.label || part.status,
      part.link,
      part.note,
      part.createdAt ? new Date(part.createdAt).toLocaleString("ru-RU") : "",
      part.printedAt ? new Date(part.printedAt).toLocaleString("ru-RU") : "",
    ]);
  }
  const csv = "\uFEFF" + rows.map((row) => row.map(csvCell).join(";")).join("\r\n");
  download(new Blob([csv], { type: "text/csv;charset=utf-8" }), "detali-" + stamp() + ".csv");
  toast("CSV скачан");
}

async function exportJson() {
  setSync("saving");
  toast("Готовим резервную копию…");
  const parts = state.parts.map((part) => ({ ...part }));
  let photoWarning = false;

  // Фото загружаем по частям: большой ответ на такой сети может оборваться.
  for (const part of parts) {
    if (!part.hasPhoto || part.photo) continue;
    try {
      part.photo = await fetchPhoto(part.id);
    } catch {
      part.photo = "";
      photoWarning = true;
    }
  }

  const payload = {
    app: "print-parts",
    version: 3,
    exportedAt: new Date().toISOString(),
    parts,
    models: state.models,
    colors: state.colors,
    orders: state.orders,
    plastics: state.plastics,
    dictionary: state.dictionary,
  };
  download(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), "detali-backup-" + stamp() + ".json");
  setSync("ok");
  toast(photoWarning ? "Копия скачана без части фото (не удалось загрузить)" : "Резервная копия скачана", photoWarning);
}

async function importJson(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const parts = Array.isArray(data) ? data : data.parts;
    if (!Array.isArray(parts)) throw new Error("В файле нет массива parts");
    if (!parts.length) { toast("В файле нет деталей", true); return; }
    if (!confirm("Импортировать " + parts.length + " деталей? Совпадающие записи будут заменены.")) return;

    setSync("saving");
    const withPhotos = parts.filter((part) => part && part.photo && part.id);
    const light = parts.map((part) => (part && typeof part === "object" ? { ...part, photo: "" } : part));
    const result = await api("/import", {
      method: "POST",
      timeout: 60000,
      body: JSON.stringify({
        parts: light,
        models: Array.isArray(data.models) ? data.models : [],
        colors: Array.isArray(data.colors) ? data.colors : [],
        orders: Array.isArray(data.orders) ? data.orders : [],
        plastics: Array.isArray(data.plastics) ? data.plastics : [],
        dictionary: Array.isArray(data.dictionary) ? data.dictionary : [],
      }),
    });
    let photoErrors = 0;
    for (const part of withPhotos) {
      try {
        await uploadPhoto(part.id, part.photo);
      } catch {
        photoErrors += 1;
      }
    }
    await refresh({ quiet: true });
    const imported = result.imported ?? parts.length;
    toast(photoErrors ? "Импортировано: " + imported + ", фото с ошибкой: " + photoErrors : "Импортировано: " + imported, photoErrors > 0);
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message || "Не удалось прочитать файл", true);
  }
}

/* ── Архив моделей и цветов ──────────────────────────────── */

const DEFAULT_COLORS = [
  "Чёрный", "Белый", "Серый", "Красный", "Синий", "Голубой", "Зелёный",
  "Жёлтый", "Оранжевый", "Прозрачный", "Серебристый", "Золотой", "Розовый",
  "Фиолетовый", "Коричневый", "Бежевый", "Бирюзовый", "Хаки",
];

function sortArchive() {
  const byName = (a, b) => String(a.name).localeCompare(String(b.name), "ru");
  state.models.sort(byName);
  state.colors.sort(byName);
}

function upsertModel(model) {
  const index = state.models.findIndex((item) => item.id === model.id);
  if (index >= 0) state.models[index] = model;
  else state.models.push(model);
  sortArchive();
}

// Модель — шаблон для деталей с тем же названием. Пустые ссылка, цена,
// вес, время и фото детали заполняются из модели. Свои значения детали не
// трогаем: сервер переписывает данные деталей только когда поле модели
// действительно сохранили в карточке.
function applyModelToParts(model) {
  if (!model || !model.name) return false;
  const key = normalizeKey(model.name);
  let changed = false;
  for (const part of state.parts) {
    if (normalizeKey(part.name) !== key) continue;
    if (model.link && !part.link) {
      part.link = model.link;
      changed = true;
    }
    const price = clampPrice(model.price);
    if (price > 0 && !(clampPrice(part.price) > 0)) {
      part.price = price;
      changed = true;
    }
    const weight = clampWeight(model.weight);
    if (weight > 0 && !(clampWeight(part.weight) > 0)) {
      part.weight = weight;
      changed = true;
    }
    const printMin = clampPrintMin(model.printMin);
    if (printMin > 0 && !(clampPrintMin(part.printMin) > 0)) {
      part.printMin = printMin;
      changed = true;
    }
    if (model.photo && !part.photo) {
      part.photo = model.photo;
      part.hasPhoto = true;
      changed = true;
    } else if (model.hasPhoto && !part.hasPhoto) {
      part.hasPhoto = true;
      changed = true;
    }
  }
  return changed;
}

function applyModelsToParts() {
  let changed = false;
  for (const model of state.models) {
    if (applyModelToParts(model)) changed = true;
  }
  return changed;
}

function upsertColor(color) {
  const index = state.colors.findIndex((item) => item.id === color.id);
  if (index >= 0) state.colors[index] = color;
  else state.colors.push(color);
  sortArchive();
}

async function rememberColor(name) {
  const clean = String(name || "").trim().slice(0, 80);
  const key = normalizeKey(clean);
  if (!clean || !key || !state.key) return;
  if (state.colors.some((color) => normalizeKey(color.name) === key)) return;
  try {
    const data = await api("/colors", { method: "POST", body: JSON.stringify({ name: clean }) });
    if (data && data.color) {
      upsertColor(data.color);
      persistCache();
      renderArchive();
      renderDatalists();
    }
  } catch {
    // Не мешаем сохранению детали: цвет можно добавить вручную позже.
  }
}

function renderDatalists() {
  const list = els.colorOptions;
  if (!list) return;
  const names = [...new Set([...DEFAULT_COLORS, ...state.colors.map((color) => color.name)])];
  list.innerHTML = names.map((name) => `<option value="${esc(name)}"></option>`).join("");
}

/* ── Галерея моделей: поиск, страницы, крупные фото ──────── */

const MODELS_PAGE_SIZE = 12;

function modelsVisible() {
  const query = normalizeKey(state.modelsSearch);
  const list = query
    ? state.models.filter((model) => normalizeKey(model.name).includes(query))
    : state.models.slice();
  return list;
}

function renderModelsPager(totalPages) {
  const box = els.modelsPager;
  if (!box) return;
  if (totalPages <= 1) { box.hidden = true; box.innerHTML = ""; return; }
  const btn = (label, page, opts = {}) =>
    `<button type="button" class="pager-btn${opts.active ? " active" : ""}"${opts.disabled ? " disabled" : ""} data-page="${page}" aria-label="Страница ${page}">${label}</button>`;
  const pages = [];
  for (let p = 1; p <= totalPages; p += 1) pages.push(btn(p, p, { active: p === state.modelsPage }));
  box.innerHTML = [btn("‹", state.modelsPage - 1, { disabled: state.modelsPage <= 1 })]
    .concat(pages).concat([btn("›", state.modelsPage + 1, { disabled: state.modelsPage >= totalPages })]).join("");
  box.hidden = false;
}

function renderArchive() {
  if (!els.modelsList) return;
  const all = modelsVisible();
  const totalPages = Math.max(1, Math.ceil(all.length / MODELS_PAGE_SIZE));
  const page = Math.min(state.modelsPage, totalPages);
  if (page !== state.modelsPage) state.modelsPage = page;
  const visible = all.slice((page - 1) * MODELS_PAGE_SIZE, page * MODELS_PAGE_SIZE);

  els.modelsList.innerHTML = visible.length
    ? visible.map((model) => {
      const specs = [];
      if (clampWeight(model.weight) > 0) specs.push(fmtWeight(model.weight));
      if (clampPrintMin(model.printMin) > 0) specs.push(fmtPrintMin(model.printMin));
      const meta = specs.join(" · ");
      const thumb = model.photo
        ? `<img src="${esc(model.photo)}" alt="" loading="lazy" data-photo>`
        : model.hasPhoto
          ? `<button type="button" class="photo-load" data-load-model-photo title="Показать фото" aria-label="Показать фото"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l5-5 4 4 3-3 4 4"/></svg></button>`
          : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 17v3h10v-3"/><path d="M12 12v2"/></svg>`;
      return `
      <div class="model-card" data-model-id="${esc(model.id)}">
        <div class="model-card-photo${model.photo || model.hasPhoto ? " has" : ""}">${thumb}</div>
        <div class="model-card-body">
          <b title="${esc(model.name)}">${esc(model.name)}</b>
          <span class="model-card-meta">${esc(meta || "без параметров")}</span>
          ${model.price > 0 ? `<span class="model-card-price">${esc(fmtMoney(model.price))} <i>за шт</i></span>` : `<span class="model-card-price empty"></span>`}
        </div>
        <div class="model-card-actions">
          <button type="button" class="icon-btn" data-model-use aria-label="Добавить «${esc(model.name)}» в работу" title="В работу">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>
          </button>
          ${model.link ? `<a class="icon-btn" href="${esc(model.link)}" target="_blank" rel="noopener noreferrer" aria-label="Открыть страницу модели" title="Открыть модель"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M19 13v6H5V5h6"/></svg></a>` : ""}
          <button type="button" class="icon-btn" data-model-edit aria-label="Изменить ${esc(model.name)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>
          </button>
          <button type="button" class="icon-btn danger" data-model-delete aria-label="Удалить ${esc(model.name)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/></svg>
          </button>
        </div>
      </div>`;
    }).join("")
    : `<p class="archive-empty">${state.models.length ? "Ничего не найдено." : "Моделей пока нет. Продиктуйте первую — она появится в подсказках при добавлении работы."}</p>`;

  renderModelsPager(totalPages);
  hydrateModelPhotos(visible);
}

// Фото моделей хранятся в базе кусками — подтягиваем лениво, по мере показа.
let modelPhotosLoading = false;

async function hydrateModelPhotos(scope) {
  if (modelPhotosLoading) return;
  const pool = Array.isArray(scope) ? scope : state.models;
  const pending = pool.filter((model) => model.hasPhoto && !model.photo);
  if (!pending.length) return;
  modelPhotosLoading = true;
  try {
    for (const model of pending) {
      const photo = await loadModelPhoto(model.id);
      if (photo) model.photo = photo;
      else model.hasPhoto = false;
    }
  } finally {
    modelPhotosLoading = false;
  }
  if (state.tab === "models") renderArchive();
}

function upsertOrder(order) {
  const index = state.orders.findIndex((item) => item.id === order.id);
  if (index >= 0) state.orders[index] = order;
  else state.orders.push(order);
}

function upsertPlastic(plastic) {
  const index = state.plastics.findIndex((item) => item.id === plastic.id);
  if (index >= 0) state.plastics[index] = plastic;
  else state.plastics.push(plastic);
}

function resetOrderForm() {
  state.editingOrderId = null;
  if (els.orderCreate) els.orderCreate.open = false;
  if (els.orderCreateLabel) els.orderCreateLabel.textContent = "Новый заказ";
  if (!els.orderForm) return;
  els.orderForm.reset();
  els.oTitle.value = "";
  if (els.oDue) els.oDue.value = "";
  els.oCancel.hidden = true;
  els.oSubmit.textContent = "Создать заказ";
}

function startEditOrder(id) {
  const order = orderById(id);
  if (!order) return;
  state.editingOrderId = id;
  if (els.orderCreate) {
    els.orderCreate.open = true;
    if (els.orderCreateLabel) els.orderCreateLabel.textContent = "Изменить заказ";
    els.orderCreate.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  els.oTitle.value = order.title;
  if (els.oDue) els.oDue.value = order.dueDate || "";
  els.oCancel.hidden = false;
  els.oSubmit.textContent = "Сохранить";
  els.oTitle.focus();
}

async function saveOrder(event) {
  event.preventDefault();
  const title = els.oTitle.value.trim();
  if (!title) { els.oTitle.focus(); return; }
  const id = state.editingOrderId;
  const payload = {
    title,
    dueDate: els.oDue ? els.oDue.value : "",
  };

  setSync("saving");
  try {
    const data = await api(id ? "/orders/" + encodeURIComponent(id) : "/orders", {
      method: id ? "PATCH" : "POST",
      body: JSON.stringify(payload),
    });
    if (data && data.order) {
      upsertOrder(data.order);
      persistCache();
      resetOrderForm();
      render();
      toast(id ? "Заказ обновлён" : "Заказ создан");
    }
    setSync("ok");
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

async function setOrderStatus(id, status) {
  const order = orderById(id);
  if (!order || order.status === status) return;
  const previous = order.status;
  order.status = status;
  // Скрытые в архив детали не должны оставаться в массовом выборе.
  if (status === "done") {
    for (const part of state.parts) {
      if (part.orderId === id) state.selected.delete(part.id);
    }
  }
  render();
  try {
    const data = await api("/orders/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ status }),
    });
    if (data && data.order) upsertOrder(data.order);
    persistCache();
    render();
    toast(status === "done" ? "Заказ перемещён в архив" : "Заказ возвращён в работу");
  } catch (error) {
    order.status = previous;
    render();
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

async function removeOrder(id) {
  const order = orderById(id);
  if (!order) return;
  if (!confirm("Удалить заказ «" + order.title + "»? Детали останутся в списке, но без заказа.")) return;
  try {
    await api("/orders/" + encodeURIComponent(id), { method: "DELETE" });
    state.orders = state.orders.filter((item) => item.id !== id);
    for (const part of state.parts) {
      if (part.orderId === id) part.orderId = "";
    }
    if (state.editingOrderId === id) resetOrderForm();
    if (state.orderFilter === id) state.orderFilter = "all";
    persistCache();
    render();
    toast("Заказ удалён");
  } catch (error) {
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

async function createQuickOrder(title) {
  setSync("saving");
  try {
    const data = await api("/orders", { method: "POST", body: JSON.stringify({ title }) });
    if (data && data.order) {
      upsertOrder(data.order);
      persistCache();
      renderOrderOptions();
      if (els.fOrder) els.fOrder.value = data.order.id;
      render();
      toast("Заказ создан: " + data.order.title);
    }
    setSync("ok");
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

function renderPlasticPhotoPreview() {
  if (!els.plPhotoPreview) return;
  els.plPhotoPreview.innerHTML = plasticPhoto
    ? `<img src="${esc(plasticPhoto)}" alt="Фото пластика"><button type="button" class="remove-photo ghost" data-remove-pl-photo>Удалить</button>`
    : "";
}

function resetPlasticForm() {
  state.editingPlasticId = null;
  plasticPhoto = "";
  if (!els.plasticForm) return;
  els.plasticForm.reset();
  els.plHex.value = "#f97316";
  els.plPrice.value = "";
  renderPlasticPhotoPreview();
  els.plCancel.hidden = true;
  els.plSubmit.textContent = "Добавить пластик";
}

function startEditPlastic(id) {
  const plastic = state.plastics.find((item) => item.id === id);
  if (!plastic) return;
  state.editingPlasticId = id;
  els.plName.value = plastic.name;
  els.plColor.value = plastic.color || "";
  els.plHex.value = plastic.hex || "#f97316";
  els.plPrice.value = clampPrice(plastic.price) > 0 ? String(clampPrice(plastic.price)) : "";
  els.plManufacturer.value = plastic.manufacturer || "";
  els.plLink.value = plastic.link || "";
  els.plNote.value = plastic.note || "";
  plasticPhoto = plastic.photo || "";
  if (!plasticPhoto && plastic.hasPhoto) {
    // Фото хранится кусками — подтянем его для карточки редактирования.
    loadPlasticPhoto(id).then((photo) => {
      if (state.editingPlasticId === id && photo) { plasticPhoto = photo; renderPlasticPhotoPreview(); }
    });
  }
  renderPlasticPhotoPreview();
  els.plCancel.hidden = false;
  els.plSubmit.textContent = "Сохранить";
  els.plName.focus();
}

async function loadPlasticPhoto(id) {
  try {
    let offset = 0;
    let total = null;
    const pieces = [];
    while (total === null || offset < total) {
      const data = await api(
        "/plastics/" + encodeURIComponent(id) + "/photo?offset=" + offset + "&length=" + PHOTO_CHUNK,
        { timeout: 30000, retries: 2 }
      );
      // Совместимость со старой версией сервера, которая отдавала фото целиком.
      if (data.chunk === undefined && typeof data.photo === "string") return data.photo;
      const chunk = typeof data.chunk === "string" ? data.chunk : "";
      if (!chunk) break;
      pieces.push(chunk);
      offset += chunk.length;
      if (typeof data.total === "number") total = data.total;
      if (data.done || !chunk) break;
    }
    return pieces.join("");
  } catch {
    return "";
  }
}

async function uploadPlasticPhoto(plasticId, dataUrl) {
  // Фото по прямой ссылке уже сохранено в базе вместе с пластиком.
  if (/^https?:\/\//i.test(dataUrl)) return true;
  const deadline = Date.now() + 90000;
  for (let offset = 0; offset < dataUrl.length; offset += PHOTO_CHUNK) {
    if (Date.now() > deadline) throw new Error("Фото не загрузилось вовремя");
    const chunk = dataUrl.slice(offset, offset + PHOTO_CHUNK);
    const final = offset + PHOTO_CHUNK >= dataUrl.length;
    await api("/plastics/" + encodeURIComponent(plasticId) + "/photo", {
      method: "PATCH",
      retries: 1,
      timeout: 15000,
      body: JSON.stringify({ offset, chunk, final }),
    });
  }
  return true;
}

async function savePlastic(event) {
  event.preventDefault();
  const name = els.plName.value.trim();
  if (!name) { els.plName.focus(); return; }

  const payload = {
    name,
    color: els.plColor.value.trim(),
    hex: els.plHex.value,
    price: clampPrice(els.plPrice.value),
    manufacturer: els.plManufacturer.value.trim(),
    link: els.plLink.value.trim(),
    note: els.plNote.value.trim(),
  };
  // Фото-ссылка уходит вместе с пластиком, data URL — после сохранения по кускам.
  if (plasticPhoto && /^https?:\/\//i.test(plasticPhoto)) payload.photo = plasticPhoto;

  const id = state.editingPlasticId;
  setSync("saving");
  try {
    const data = await api(id ? "/plastics/" + encodeURIComponent(id) : "/plastics", {
      method: id ? "PATCH" : "POST",
      body: JSON.stringify(payload),
    });
    if (data && data.plastic) {
      const plastic = data.plastic;
      if (plasticPhoto && !/^https?:\/\//i.test(plasticPhoto)) {
        // data URL: показываем сразу, грузим по кускам в фоне.
        plastic.photo = plasticPhoto;
        plastic.hasPhoto = true;
        uploadPlasticPhoto(plastic.id, plasticPhoto)
          .then(() => { persistCache(); renderPlastics(); toast("Фото пластика загружено"); })
          .catch(() => toast("Фото пластика не загрузилось", true));
      }
      upsertPlastic(plastic);
      if (payload.color) rememberColor(payload.color);
      persistCache();
      renderPlastics();
      renderTabs();
      resetPlasticForm();
      toast(id ? "Пластик обновлён" : "Пластик добавлен");
    }
    setSync("ok");
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

async function removePlastic(id) {
  const plastic = state.plastics.find((item) => item.id === id);
  if (!plastic) return;
  const title = [plastic.name, plastic.color].filter(Boolean).join(" · ");
  if (!confirm("Удалить «" + title + "» из пластиков?")) return;
  try {
    await api("/plastics/" + encodeURIComponent(id), { method: "DELETE" });
    state.plastics = state.plastics.filter((item) => item.id !== id);
    if (state.editingPlasticId === id) resetPlasticForm();
    persistCache();
    renderPlastics();
    renderTabs();
    toast("Пластик удалён");
  } catch (error) {
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

function renderModelPhotoPreview() {
  if (!els.mPhotoPreview) return;
  els.mPhotoPreview.innerHTML = modelPhoto
    ? `<img src="${esc(modelPhoto)}" alt="Фото модели"><button type="button" class="remove-photo ghost" data-remove-m-photo>Удалить</button>`
    : "";
}

function resetModelForm() {
  state.editingModelId = null;
  modelPhoto = "";
  if (!els.modelForm) return;
  els.modelForm.reset();
  els.mPrice.value = "";
  els.mLink.value = "";
  if (els.mWeight) els.mWeight.value = "";
  if (els.mPrint) els.mPrint.value = "";
  renderModelPhotoPreview();
  els.modelCancel.hidden = true;
  els.modelSubmit.textContent = "Добавить в архив";
}

function startEditModel(id) {
  const model = state.models.find((item) => item.id === id);
  if (!model) return;
  state.editingModelId = id;
  els.mName.value = model.name;
  els.mPrice.value = clampPrice(model.price) > 0 ? String(clampPrice(model.price)) : "";
  els.mLink.value = model.link || "";
  if (els.mWeight) els.mWeight.value = clampWeight(model.weight) > 0 ? String(clampWeight(model.weight)) : "";
  if (els.mPrint) els.mPrint.value = clampPrintMin(model.printMin) > 0 ? String(clampPrintMin(model.printMin)) : "";
  modelPhoto = model.photo || "";
  if (!modelPhoto && model.hasPhoto) {
    loadModelPhoto(id).then((photo) => {
      if (state.editingModelId === id && photo) { modelPhoto = photo; renderModelPhotoPreview(); }
    });
  }
  renderModelPhotoPreview();
  els.modelCancel.hidden = false;
  els.modelSubmit.textContent = "Сохранить";
  els.mName.focus();
}

async function loadModelPhoto(id) {
  try {
    let offset = 0;
    let total = null;
    const pieces = [];
    while (total === null || offset < total) {
      const data = await api(
        "/models/" + encodeURIComponent(id) + "/photo?offset=" + offset + "&length=" + PHOTO_CHUNK,
        { timeout: 30000, retries: 2 }
      );
      if (data.chunk === undefined && typeof data.photo === "string") return data.photo;
      const chunk = typeof data.chunk === "string" ? data.chunk : "";
      if (!chunk) break;
      pieces.push(chunk);
      offset += chunk.length;
      if (typeof data.total === "number") total = data.total;
      if (data.done || !chunk) break;
    }
    return pieces.join("");
  } catch {
    return "";
  }
}

async function uploadModelPhoto(modelId, dataUrl) {
  if (/^https?:\/\//i.test(dataUrl)) return true;
  const deadline = Date.now() + 90000;
  for (let offset = 0; offset < dataUrl.length; offset += PHOTO_CHUNK) {
    if (Date.now() > deadline) throw new Error("Фото не загрузилось вовремя");
    const chunk = dataUrl.slice(offset, offset + PHOTO_CHUNK);
    const final = offset + PHOTO_CHUNK >= dataUrl.length;
    await api("/models/" + encodeURIComponent(modelId) + "/photo", {
      method: "PATCH",
      retries: 1,
      timeout: 15000,
      body: JSON.stringify({ offset, chunk, final }),
    });
  }
  return true;
}

async function saveModel(event) {
  event.preventDefault();
  const name = els.mName.value.trim();
  if (!name) { els.mName.focus(); return; }

  const id = state.editingModelId;
  const payload = {
    name,
    price: clampPrice(els.mPrice.value),
    link: els.mLink.value.trim(),
    weight: clampWeight(els.mWeight ? els.mWeight.value : 0),
    printMin: clampPrintMin(els.mPrint ? els.mPrint.value : 0),
  };
  // Фото-ссылка уходит вместе с моделью, data URL — после сохранения по кускам.
  if (modelPhoto && /^https?:\/\//i.test(modelPhoto)) payload.photo = modelPhoto;

  setSync("saving");
  try {
    const data = await api(id ? "/models/" + encodeURIComponent(id) : "/models", {
      method: id ? "PATCH" : "POST",
      body: JSON.stringify(payload),
    });
    if (data && data.model) {
      const model = data.model;
      upsertModel(model);
      applyModelToParts(model);
      if (modelPhoto && !/^https?:\/\//i.test(modelPhoto)) {
        model.photo = modelPhoto;
        model.hasPhoto = true;
        uploadModelPhoto(model.id, modelPhoto)
          .then(() => {
            persistCache();
            render();
            // Сервер уже разложил фото по одноимённым деталям — забираем их.
            refresh({ quiet: true });
            toast("Фото модели загружено");
          })
          .catch(() => toast("Фото модели не загрузилось", true));
      }
      persistCache();
      render();
      resetModelForm();
      // Сервер уже обновил одноимённые детали — забираем точные значения.
      refresh({ quiet: true });
      toast(id || data.updated ? "Модель обновлена вместе с деталями" : "Модель добавлена в архив");
    }
    setSync("ok");
  } catch (error) {
    setSync("ok");
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

// Кнопка «В работу» в карточке модели: заполняет форму на вкладке «Работа».
function useModelInAddForm(model) {
  els.quickInput.value = model.name;
  if (els.fQty) els.fQty.value = 1;
  if (els.fPrice) els.fPrice.value = clampPrice(model.price) > 0 ? String(clampPrice(model.price)) : "";
  if (els.fColor) els.fColor.value = "";
  if (els.fPriority) els.fPriority.value = "normal";
  if (els.fLink) els.fLink.value = model.link || "";
  if (els.fWeight) els.fWeight.value = clampWeight(model.weight) > 0 ? String(clampWeight(model.weight)) : "";
  if (els.fPrint) els.fPrint.value = clampPrintMin(model.printMin) > 0 ? String(clampPrintMin(model.printMin)) : "";
  if (els.fOrder) els.fOrder.value = "";
  // Дальнейший ввод названия снова управляет автозаполнением этих полей.
  for (const field of [els.fQty, els.fPrice, els.fLink, els.fWeight, els.fPrint]) {
    if (field) field.dataset.auto = "1";
  }
  // Фото модели переезжает в карточку новой детали.
  attachModelPhotoToPart(model);
  switchTab("parts");
  els.quickInput.focus();
  toast("Модель «" + model.name + "» — заполните количество и добавьте");
}

// Кладём фото модели в форму добавления: ссылка или data URL уходят с деталью,
// несобранное фото (hasPhoto) сначала подтянем по кускам.
function attachModelPhotoToPart(model) {
  if (model && model.photo) {
    setPendingPhoto(model.photo, model.id);
    return;
  }
  setPendingPhoto("");
  if (!model || !model.hasPhoto) return;
  loadModelPhoto(model.id).then((photo) => {
    // Пользователь мог уже выбрать своё фото — не мешаем; иначе проверяем,
    // что в поле всё ещё эта модель (по кнопке «В работу» или по диктовке).
    if (photo && !state.pendingPhoto && parsePhrase(els.quickInput.value).modelId === model.id) {
      setPendingPhoto(photo, model.id);
    }
  });
}

function setPendingPhoto(data, source = "") {
  state.pendingPhoto = data;
  pendingPhotoSource = data ? source : "";
  els.fPhoto.value = "";
  els.photoPreview.innerHTML = data
    ? `<img src="${esc(data)}" alt="Фото детали"><button type="button" class="remove-photo ghost" data-remove-photo>Удалить</button>`
    : "";
}

async function removeArchiveItem(kind, id) {
  const item = (kind === "model" ? state.models : state.colors).find((entry) => entry.id === id);
  if (!item) return;
  if (!confirm("Удалить «" + item.name + "» из архива?")) return;
  try {
    await api("/" + (kind === "model" ? "models" : "colors") + "/" + encodeURIComponent(id), { method: "DELETE" });
    if (kind === "model") state.models = state.models.filter((entry) => entry.id !== id);
    else state.colors = state.colors.filter((entry) => entry.id !== id);
    if (kind === "model" && state.editingModelId === id) resetModelForm();
    persistCache();
    renderArchive();
    renderDatalists();
    renderTabs();
    toast("Удалено из архива");
  } catch (error) {
    if (error.status === 401) showLogin();
    else toast(error.message, true);
  }
}

/* ── Тема ────────────────────────────────────────────────── */

function systemPrefersDark() {
  try { return window.matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; }
}

function applyTheme(pref, save = true) {
  const choice = ["light", "dark", "system"].includes(pref) ? pref : "system";
  state.theme = choice;
  if (save) {
    try { localStorage.setItem(LS_THEME, choice); } catch {}
  }
  const dark = choice === "dark" || (choice === "system" && systemPrefersDark());
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", dark ? "#0e1116" : "#f97316");
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.classList.toggle("active", button.dataset.themeChoice === choice);
  }
}

function initTheme() {
  try { themeMedia = window.matchMedia("(prefers-color-scheme: dark)"); } catch {}
  if (themeMedia) {
    const onChange = () => { if (state.theme === "system") applyTheme("system", false); };
    if (themeMedia.addEventListener) themeMedia.addEventListener("change", onChange);
    else if (themeMedia.addListener) themeMedia.addListener(onChange);
  }
  applyTheme(state.theme, false);
}

/* ── Фото на весь экран ──────────────────────────────────── */

function openLightbox(src) {
  if (!src) return;
  els.lightboxImg.src = src;
  els.lightbox.hidden = false;
}

function closeLightbox() {
  els.lightbox.hidden = true;
  els.lightboxImg.removeAttribute("src");
}

/* ── Диктовка ────────────────────────────────────────────── */

const MIC_PLACEHOLDER = "Например: «Шестерёнка 4 шт, PETG, чёрный, срочно»";

function setMicUi(mode) {
  const mic = dictationTarget === "part" ? els.micBtn : (dictationTarget === "model" ? els.mMic : els.plMic);
  if (mic) {
    mic.classList.toggle("is-listening", mode === "recording");
    mic.classList.toggle("is-busy", mode === "working");
    mic.setAttribute("aria-pressed", String(mode === "recording"));
    mic.disabled = mode === "working";
  }
  if (dictationTarget === "part") {
    if (mode === "recording") els.quickInput.placeholder = "Говорите… Нажмите микрофон, чтобы закончить";
    else if (mode === "working") els.quickInput.placeholder = "Распознаю речь…";
    else els.quickInput.placeholder = MIC_PLACEHOLDER;
  } else if (dictationTarget === "model") {
    els.mName.placeholder = mode === "recording" || mode === "working"
      ? (mode === "recording" ? "Говорите…" : "Распознаю речь…")
      : "Название модели";
  } else {
    els.plName.placeholder = mode === "recording" || mode === "working"
      ? (mode === "recording" ? "Говорите…" : "Распознаю речь…")
      : "Материал, например PETG";
  }
}

function canRecordAudio() {
  return Boolean(
    navigator.mediaDevices &&
    navigator.mediaDevices.getUserMedia &&
    window.MediaRecorder
  );
}

function preferredAudioMime() {
  const variants = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
  return variants.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

async function startRecording() {
  micBusy = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    micBusy = false;
    const denied = error && (error.name === "NotAllowedError" || error.name === "SecurityError");
    toast(denied ? "Разрешите доступ к микрофону в настройках браузера" : "Микрофон не найден", true);
    return;
  }

  mediaStream = stream;
  mediaChunks = [];
  recordCancelled = false;
  const mime = preferredAudioMime();
  try {
    mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch {
    mediaRecorder = new MediaRecorder(stream);
  }

  mediaRecorder.addEventListener("dataavailable", (event) => {
    if (event.data && event.data.size) mediaChunks.push(event.data);
  });
  mediaRecorder.addEventListener("error", () => {
    toast("Не удалось записать звук", true);
    stopRecording(true);
  });
  mediaRecorder.addEventListener("stop", () => {
    finishRecording();
  });

  try {
    mediaRecorder.start();
  } catch {
    stopTracks();
    micBusy = false;
    toast("Не удалось включить микрофон", true);
    return;
  }

  listening = true;
  recordStartedAt = Date.now();
  micBusy = false;
  setMicUi("recording");
  vibrate(10);
  clearTimeout(recordTimer);
  recordTimer = setTimeout(() => stopRecording(false), MAX_RECORD_MS);
}

function stopTracks() {
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      try { track.stop(); } catch {}
    }
  }
  mediaStream = null;
}

function stopRecording(cancel = false) {
  clearTimeout(recordTimer);
  recordTimer = null;
  if (cancel) recordCancelled = true;
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    try { mediaRecorder.stop(); } catch { finishRecording(); }
    return;
  }
  if (cancel) {
    listening = false;
    micBusy = false;
    setMicUi("idle");
    stopTracks();
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("Не удалось прочитать запись"));
    reader.readAsDataURL(blob);
  });
}

async function uploadAndTranscribe(base64, mime) {
  if (base64.length > MAX_AUDIO_CHARS) throw new Error("Запись слишком длинная");
  const id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(16).slice(2);
  await api("/stt", {
    method: "POST",
    timeout: 20000,
    body: JSON.stringify({ id, mime: String(mime || "audio/webm").split(";")[0] }),
  });

  const deadline = Date.now() + 120000;
  for (let offset = 0; offset < base64.length; offset += AUDIO_CHUNK) {
    if (Date.now() > deadline) throw new Error("Запись не отправилась вовремя");
    const chunk = base64.slice(offset, offset + AUDIO_CHUNK);
    const final = offset + AUDIO_CHUNK >= base64.length;
    await api("/stt/" + encodeURIComponent(id), {
      method: "PATCH",
      timeout: 20000,
      body: JSON.stringify({ offset, chunk, final }),
    });
  }

  const data = await api("/stt/" + encodeURIComponent(id), { method: "POST", timeout: 90000 });
  return String((data && data.text) || "").trim();
}

function dictationInput() {
  if (dictationTarget === "model") return els.mName;
  if (dictationTarget === "plastic") return els.plName;
  return els.quickInput;
}

// Разобрать распознанный текст и разложить по полям активной формы.
function applyDictatedText(text) {
  if (dictationTarget === "model") return applyModelPhrase(text);
  if (dictationTarget === "plastic") return applyPlasticPhrase(text);
  syncParsedFields();
}

async function finishRecording() {
  const elapsed = Date.now() - recordStartedAt;
  const mime = (mediaRecorder && mediaRecorder.mimeType) || "audio/webm";
  const chunks = mediaChunks;
  mediaChunks = [];
  mediaRecorder = null;
  listening = false;
  stopTracks();
  clearTimeout(recordTimer);
  recordTimer = null;
  const input = dictationInput();

  if (recordCancelled) {
    setMicUi("idle");
    return;
  }
  if (elapsed < 500 || !chunks.length) {
    setMicUi("idle");
    toast("Слишком короткая запись — попробуйте ещё раз", true);
    input.focus();
    return;
  }

  const blob = new Blob(chunks, { type: mime });
  if (blob.size < 800) {
    setMicUi("idle");
    toast("Не расслышал — попробуйте ещё раз", true);
    input.focus();
    return;
  }

  micBusy = true;
  setMicUi("working");
  try {
    const base64 = await blobToBase64(blob);
    const text = await uploadAndTranscribe(base64, mime);
    if (text) {
      const corrected = applyDictionaryRules(text);
      input.value = corrected;
      applyDictatedText(corrected);
      toast("Распознано: " + corrected);
      vibrate(12);
    } else {
      toast("Речь не распознана — попробуйте ещё раз", true);
    }
  } catch (error) {
    if (error.status === 401) showLogin();
    else if (error.status === 503) toast("Распознавание на сервере не подключено. Используйте микрофон на клавиатуре.", true);
    else toast("Не удалось распознать: " + error.message, true);
  } finally {
    micBusy = false;
    setMicUi("idle");
    input.focus();
  }
}

function startWebSpeech() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    toast("Браузер не поддерживает диктовку. Используйте микрофон на клавиатуре.", true);
    els.quickInput.focus();
    return;
  }

  const input = dictationInput();
  try {
    recognition = new SpeechRecognition();
    recognition.lang = "ru-RU";
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      listening = true;
      setMicUi("recording");
      vibrate(10);
    };

    recognition.onresult = (event) => {
      let transcript = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        transcript += event.results[i][0].transcript;
      }
      if (transcript.trim()) {
        const corrected = applyDictionaryRules(transcript.trim());
        input.value = corrected;
        applyDictatedText(corrected);
      }
    };

    recognition.onerror = (event) => {
      const messages = {
        "not-allowed": "Разрешите доступ к микрофону в настройках браузера",
        "service-not-allowed": "Браузер запретил встроенную диктовку. Используйте микрофон на клавиатуре.",
        "no-speech": "Не расслышал — попробуйте ещё раз",
        network: "Встроенная диктовка недоступна в этой сети. Используйте микрофон на клавиатуре.",
        "audio-capture": "Микрофон не найден",
      };
      const message = messages[event.error];
      if (message) toast(message, true);
      if (event.error === "network" || event.error === "service-not-allowed" || event.error === "not-allowed") {
        input.focus();
      }
    };

    recognition.onend = () => {
      listening = false;
      setMicUi("idle");
      applyDictatedText(input.value);
      input.focus();
    };

    recognition.start();
  } catch {
    toast("Не удалось включить микрофон", true);
  }
}

function toggleMic() {
  if (micBusy) return;

  if (listening) {
    if (mediaRecorder && mediaRecorder.state !== "inactive") stopRecording();
    else if (recognition) { try { recognition.stop(); } catch {} }
    return;
  }

  if (canRecordAudio()) {
    startRecording();
    return;
  }
  startWebSpeech();
}

/* ── Диктовка моделей и пластиков ────────────────────────── */

// «2 часа 15 минут», «90 мин», «1ч 30м» → минуты.
function spokenDurationToMinutes(text) {
  let minutes = 0;
  const hours = text.match(/(\d{1,3})\s*(?:час(?:а|ов)?|ч\b|h\b)/i);
  if (hours) minutes += parseInt(hours[1], 10) * 60;
  const mins = text.match(/(\d{1,4})\s*(?:мин(?:ут(?:ы|у)?)?|m(?:in)?\b)/i);
  if (mins) minutes += parseInt(mins[1], 10);
  if (!minutes) {
    const only = text.match(/^(\d{1,4})$/);
    if (only) minutes = parseInt(only[1], 10);
  }
  return minutes;
}

function parseModelPhrase(text) {
  let s = " " + String(text || "").replace(/\s+/g, " ").trim() + " ";
  const result = {
    name: "", price: 0, weight: 0, printMin: 0,
    modelId: "", isFromArchive: false,
  };

  // Модель из архива: «…, напечатай луноход» — берём её карточку целиком.
  const modelMatch = findArchiveMatch(s, state.models);
  if (modelMatch) {
    const model = modelMatch.item;
    result.name = model.name;
    result.modelId = model.id;
    result.isFromArchive = true;
    result.price = clampPrice(model.price);
    result.weight = clampWeight(model.weight);
    result.printMin = clampPrintMin(model.printMin);
    s = s.replace(modelMatch.match[0], " ");
  }

  const price = s.match(PRICE_RX);
  if (price) {
    result.price = clampPrice(price[1]);
    s = s.replace(price[0], " ");
  }

  const grams = s.match(/(?<!\d)(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:г\b|гр\b|грамм\w*|g\b)/iu);
  if (grams) {
    result.weight = clampWeight(grams[1]);
    s = s.replace(grams[0], " ");
  } else {
    const kg = s.match(/(?<!\d)(\d{1,2}(?:[.,]\d{1,3})?)\s*(?:кг|kg)\b/iu);
    if (kg) {
      result.weight = clampWeight(Number(kg[1].replace(",", ".")) * 1000);
      s = s.replace(kg[0], " ");
    }
  }

  const time = s.match(TIME_RX);
  if (time) {
    result.printMin = clampPrintMin(spokenDurationToMinutes(time[0]));
    s = s.replace(time[0], " ");
  }

  while (CMD_RX.test(s)) s = s.replace(CMD_RX, " ");
  s = s
    .replace(/[;,]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s,;.:\-–—]+|[\s,;.:\-–—]+$/g, "");
  if (s && !result.name) result.name = titleCase(s);
  return result;
}

function applyModelPhrase(text) {
  const parsed = parseModelPhrase(text);
  const input = dictationInput();
  if (parsed.isFromArchive) {
    els.mName.value = parsed.name;
    if (parsed.price > 0) els.mPrice.value = String(parsed.price);
    if (parsed.weight > 0) els.mWeight.value = String(parsed.weight);
    if (parsed.printMin > 0) els.mPrint.value = String(parsed.printMin);
    const model = state.models.find((item) => item.id === parsed.modelId);
    if (model) {
      modelPhoto = model.photo || "";
      if (!modelPhoto && model.hasPhoto) toast("Фото подгрузится в списке");
      renderModelPhotoPreview();
    }
    toast("Модель из архива: " + parsed.name);
    return;
  }
  if (!parsed.name) { toast("Не расслышал название модели", true); input.focus(); return; }
  els.mName.value = parsed.name;
  if (parsed.price > 0) els.mPrice.value = String(parsed.price);
  if (parsed.weight > 0) els.mWeight.value = String(parsed.weight);
  if (parsed.printMin > 0) els.mPrint.value = String(parsed.printMin);
  toast("Заполнено: " + parsed.name);
}

function parsePlasticPhrase(text) {
  let s = " " + String(text || "").replace(/\s+/g, " ").trim() + " ";
  const result = { name: "", color: "", price: 0, manufacturer: "", hex: "" };

  // Существующий пластик: «тот же PETG золотой» — берём его карточку.
  const plasticMatch = findArchiveMatch(s, state.plastics);
  if (plasticMatch) {
    const plastic = plasticMatch.item;
    result.name = plastic.name;
    result.color = plastic.color || "";
    result.hex = plastic.hex || "";
    result.price = clampPrice(plastic.price);
    result.manufacturer = plastic.manufacturer || "";
    s = s.replace(plasticMatch.match[0], " ");
  }

  for (const [label, rx] of MATERIALS) {
    const match = s.match(rx);
    if (match) { result.name = result.name || label; s = s.replace(match[0], " "); break; }
  }

  const colorMatch = findArchiveMatch(s, state.colors);
  if (colorMatch) {
    result.color = colorMatch.item.name;
    if (!result.hex) {
      const known = state.plastics.find((p) => p.name === result.name && p.color === result.color);
      if (known) result.hex = known.hex || "";
    }
    s = s.replace(colorMatch.match[0], " ");
  } else {
    for (const [label, rx] of COLORS) {
      const match = s.match(rx);
      if (match) {
        result.color = label;
        const known = state.plastics.find((p) => p.name === result.name && p.color === label);
        if (known) result.hex = known.hex || "";
        s = s.replace(match[0], " ");
        break;
      }
    }
  }
  if (!result.color) {
    const colorMark = s.match(COLOR_MARK_RX);
    if (colorMark) {
      let phrase = colorMark[1].trim();
      phrase = phrase.split(/[,.;]|\s+(?:и|с|со|для|под|на|в|из|материал|количество)\s+/iu)[0].trim();
      if (phrase.length >= 3) {
        result.color = titleCase(phrase);
        s = s.replace(colorMark[0], " ");
      }
    }
  }

  const price = s.match(PRICE_RX);
  if (price) {
    result.price = clampPrice(price[1]);
    s = s.replace(price[0], " ");
  }

  const maker = s.match(/(?:производител[ья]\s+|от\s+)([A-Za-zА-Яа-яЁё][\w\- ]{1,40})/iu);
  if (maker) {
    result.manufacturer = maker[1].trim().split(/\s+/).slice(0, 3).join(" ");
    s = s.replace(maker[0], " ");
  }

  s = s
    .replace(/[;,]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s,;.:\-–—]+|[\s,;.:\-–—]+$/g, "");
  if (s && !result.name) {
    // Нераспознанный материал: первое слово фразы.
    result.name = titleCase(s.split(/\s+/).slice(0, 2).join(" "));
    s = "";
  }
  if (s && !result.manufacturer) result.manufacturer = s;
  return result;
}

function applyPlasticPhrase(text) {
  const parsed = parsePlasticPhrase(text);
  if (!parsed.name && !parsed.color && !parsed.price) {
    toast("Не расслышал пластик — скажите материал и цвет", true);
    dictationInput().focus();
    return;
  }
  if (parsed.name) els.plName.value = parsed.name;
  if (parsed.color) els.plColor.value = parsed.color;
  if (parsed.hex) els.plHex.value = parsed.hex;
  if (parsed.price > 0) els.plPrice.value = String(parsed.price);
  if (parsed.manufacturer) els.plManufacturer.value = parsed.manufacturer;
  toast(parsed.name || parsed.color ? "Заполнено: " + [parsed.name, parsed.color].filter(Boolean).join(" · ") : "Заполнено");
}

/* ── Меню и установка ────────────────────────────────────── */

function toggleMenu(force) {
  const next = typeof force === "boolean" ? force : els.menuPop.hidden;
  els.menuPop.hidden = !next;
  els.menuBtn.setAttribute("aria-expanded", String(next));
}

function setupInstall() {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event;
    els.installBtn.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    els.installBtn.hidden = true;
    toast("Приложение установлено");
  });
}

const SW_VERSION = "22";

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") return;

  try {
    // Старый service worker работал по схеме «сеть в приоритете» и мог
    // зависнуть на медленной сети. Убираем его и ставим версию с кэшем.
    const registrations = await navigator.serviceWorker.getRegistrations();
    for (const registration of registrations) {
      const worker = registration.active || registration.waiting || registration.installing;
      const url = worker ? worker.scriptURL : "";
      if (!url.includes("sw.js?v=" + SW_VERSION)) await registration.unregister();
    }
    // Регистрация не должна держать приложение: на сетях с заблокированным
    // HTTP/3 загрузка sw.js может зависнуть.
    await Promise.race([
      navigator.serviceWorker.register("sw.js?v=" + SW_VERSION, { updateViaCache: "none" }),
      new Promise((resolve) => setTimeout(resolve, 10000)),
    ]);
  } catch {}
}

/* ── События ─────────────────────────────────────────────── */

function bind() {
  els.quickInput.addEventListener("input", () => {
    // Пустое поле — начало новой диктовки: снова разрешаем автоподстановку.
    if (!els.quickInput.value.trim()) {
      els.fMaterial.dataset.auto = "1";
      els.fColor.dataset.auto = "1";
      if (els.fLink) els.fLink.dataset.auto = "1";
    }
    syncParsedFields();
  });
  els.quickInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); addPart(); }
  });

  if (els.plasticChoice) {
    els.plasticChoice.addEventListener("click", (event) => {
      const button = event.target.closest("[data-plastic-choice]");
      if (!button) return;
      const plastic = state.plastics.find((item) => item.id === button.dataset.plasticChoice);
      if (!plastic) return;
      els.fMaterial.value = plastic.name || "";
      els.fColor.value = plastic.color || "";
      // Это уже выбор пользователя: при следующем вводе не переспрашиваем.
      els.fMaterial.dataset.auto = "0";
      els.fColor.dataset.auto = "0";
      syncParsedFields();
      toast("Пластик: " + [plastic.name, plastic.color].filter(Boolean).join(" · "));
    });
  }
  if (els.micBtn) els.micBtn.addEventListener("click", () => { dictationTarget = "part"; toggleMic(); });
  els.addBtn.addEventListener("click", addPart);

  els.detailsToggle.addEventListener("click", () => {
    const open = els.details.hidden;
    els.details.hidden = !open;
    els.detailsToggle.setAttribute("aria-expanded", String(open));
  });

  for (const field of [els.fQty, els.fPrice, els.fMaterial, els.fColor, els.fPriority, els.fLink, els.fWeight, els.fPrint]) {
    if (!field) continue;
    const markDirty = () => { field.dataset.auto = "0"; };
    field.addEventListener("input", markDirty);
    field.addEventListener("change", markDirty);
    field.dataset.auto = "1";
  }

  if (els.ePrice) els.ePrice.addEventListener("input", updateEditTotal);
  if (els.eQty) {
    els.eQty.addEventListener("input", () => {
      updateEditTotal();
      updateEditPrinted();
    });
  }

  els.photoBtn.addEventListener("click", () => els.fPhoto.click());
  if (els.photoUrlBtn) els.photoUrlBtn.addEventListener("click", () => pickPhotoByUrl("add"));
  els.fPhoto.addEventListener("change", (event) => {
    pickPhoto(event.target.files[0], "add");
    event.target.value = "";
  });
  els.photoPreview.addEventListener("click", (event) => {
    if (event.target.closest("[data-remove-photo]")) {
      setPendingPhoto("");
    }
  });

  els.parts.addEventListener("click", (event) => {
    // Действия в шапке папки заказа не должны раскрывать/сворачивать её.
    const folderAction = event.target.closest("[data-folder-edit], [data-folder-complete], [data-folder-restore]");
    if (folderAction) {
      event.preventDefault();
      event.stopPropagation();
      const folder = folderAction.closest("[data-order-folder]");
      if (!folder) return;
      const id = folder.dataset.orderFolder;
      if (folderAction.hasAttribute("data-folder-edit")) startEditOrder(id);
      else if (folderAction.hasAttribute("data-folder-complete")) setOrderStatus(id, "done");
      else setOrderStatus(id, "active");
      return;
    }
    const edit = event.target.closest("[data-edit]");
    if (edit) {
      const row = edit.closest(".part-row");
      if (row) openEdit(row.dataset.id);
      return;
    }
    const load = event.target.closest("[data-load-photo]");
    if (load) {
      const row = load.closest(".part-row");
      if (row) loadPartPhoto(row.dataset.id);
      return;
    }
    const step = event.target.closest("[data-printed]");
    if (step) {
      const row = step.closest(".part-row");
      if (row) changePrinted(row.dataset.id, Number(step.dataset.printed) || 0);
      return;
    }
    const image = event.target.closest("img[data-photo]");
    if (image) openLightbox(image.src);
  });

  els.parts.addEventListener("change", (event) => {
    const row = event.target.closest(".part-row");
    if (!row) return;
    if (event.target.classList.contains("row-check")) {
      if (event.target.checked) state.selected.add(row.dataset.id);
      else state.selected.delete(row.dataset.id);
      updateBulkBar();
    } else if (event.target.classList.contains("status-select")) {
      changeStatus(row.dataset.id, event.target.value);
    }
  });

  els.printList.addEventListener("click", (event) => {
    const step = event.target.closest("[data-print-step]");
    if (step) {
      const row = step.closest("[data-print-key]");
      if (row) changeGroupPrinted(row.dataset.printKey, Number(step.dataset.printStep) || 0);
      return;
    }
    const photo = event.target.closest("[data-print-photo]");
    if (photo) loadPartPhoto(photo.dataset.printPhoto);
  });

  if (els.printShowDone) {
    els.printShowDone.addEventListener("change", () => {
      state.printShowDone = els.printShowDone.checked;
      renderPrintList();
    });
  }

  els.selectAll.addEventListener("change", () => {
    const list = visibleParts();
    if (els.selectAll.checked) list.forEach((part) => state.selected.add(part.id));
    else list.forEach((part) => state.selected.delete(part.id));
    render();
  });

  els.bulkbar.addEventListener("click", (event) => {
    const button = event.target.closest("[data-bulk]");
    if (button) bulkAction(button.dataset.bulk);
  });

  els.stats.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.filter = state.filter === button.dataset.filter ? "all" : button.dataset.filter;
    render();
  });

  els.filterChips.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.filter = button.dataset.filter;
    render();
  });

  els.search.addEventListener("input", () => {
    state.search = els.search.value;
    render();
  });

  if (els.modelsSearch) {
    els.modelsSearch.addEventListener("input", () => {
      state.modelsSearch = els.modelsSearch.value;
      state.modelsPage = 1;
      renderArchive();
    });
  }

  if (els.modelsPager) {
    els.modelsPager.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-page]");
      if (!btn || btn.disabled) return;
      state.modelsPage = Math.max(1, Number(btn.dataset.page) || 1);
      renderArchive();
      els.modelsList.scrollIntoView({ block: "start" });
    });
  }

  els.sort.addEventListener("change", () => {
    state.sort = els.sort.value;
    render();
  });

  if (els.orderFilter) {
    els.orderFilter.addEventListener("change", () => {
      state.orderFilter = els.orderFilter.value;
      render();
    });
  }

  for (const button of document.querySelectorAll("[data-tab]")) {
    button.addEventListener("click", () => switchTab(button.dataset.tab));
  }

  if (els.orderForm) els.orderForm.addEventListener("submit", saveOrder);
  if (els.oCancel) els.oCancel.addEventListener("click", resetOrderForm);
  if (els.ordersActive) {
    els.ordersActive.addEventListener("click", (event) => {
      const card = event.target.closest("[data-order-id]");
      if (!card) return;
      const id = card.dataset.orderId;
      if (event.target.closest("[data-order-edit]")) { startEditOrder(id); return; }
      if (event.target.closest("[data-order-complete]")) { setOrderStatus(id, "done"); return; }
      if (event.target.closest("[data-order-delete]")) { removeOrder(id); return; }
      const part = event.target.closest("[data-order-part]");
      if (part) openEdit(part.dataset.orderPart);
    });
  }
  if (els.ordersDone) {
    els.ordersDone.addEventListener("click", (event) => {
      const card = event.target.closest("[data-order-id]");
      if (!card) return;
      const id = card.dataset.orderId;
      if (event.target.closest("[data-order-restore]")) { setOrderStatus(id, "active"); return; }
      if (event.target.closest("[data-order-delete]")) { removeOrder(id); return; }
      const part = event.target.closest("[data-order-part]");
      if (part) openEdit(part.dataset.orderPart);
    });
  }

  if (els.fOrder) {
    els.fOrder.addEventListener("change", () => {
      if (els.fOrder.value !== "__new__") return;
      const title = prompt("Название нового заказа:");
      if (!title || !title.trim()) { els.fOrder.value = ""; return; }
      createQuickOrder(title.trim());
    });
  }
  if (els.plasticForm) els.plasticForm.addEventListener("submit", savePlastic);
  if (els.plCancel) els.plCancel.addEventListener("click", resetPlasticForm);
  if (els.plasticsList) {
    els.plasticsList.addEventListener("click", (event) => {
      const image = event.target.closest("img[data-plastic-photo]");
      if (image) { openLightbox(image.src); return; }
      if (event.target.closest("[data-load-plastic-photo]")) {
        const row = event.target.closest("[data-plastic-id]");
        const plastic = row && state.plastics.find((item) => item.id === row.dataset.plasticId);
        if (plastic) loadPlasticPhoto(plastic.id).then((photo) => {
          if (photo) { plastic.photo = photo; renderPlastics(); } else plastic.hasPhoto = false;
        });
        return;
      }
      const row = event.target.closest("[data-plastic-id]");
      if (!row) return;
      if (event.target.closest("[data-plastic-edit]")) { startEditPlastic(row.dataset.plasticId); return; }
      if (event.target.closest("[data-plastic-delete]")) { removePlastic(row.dataset.plasticId); }
    });
  }

  if (els.dictionaryForm) els.dictionaryForm.addEventListener("submit", addDictionaryRule);
  if (els.dictionaryList) {
    els.dictionaryList.addEventListener("click", (event) => {
      const button = event.target.closest("[data-dictionary-delete]");
      if (!button) return;
      const item = button.closest("[data-dictionary-id]");
      if (item) removeDictionaryRule(item.dataset.dictionaryId);
    });
  }

  els.menuBtn.addEventListener("click", () => toggleMenu());
  els.menuPop.addEventListener("click", (event) => {
    const themeButton = event.target.closest("[data-theme-choice]");
    if (themeButton) {
      applyTheme(themeButton.dataset.themeChoice);
      return;
    }

    const item = event.target.closest("[data-menu]");
    if (!item) return;
    toggleMenu(false);
    const action = item.dataset.menu;
    if (action === "refresh") refresh();
    if (action === "archive") switchTab("models");
    if (action === "csv") exportCsv();
    if (action === "backup") exportJson();
    if (action === "restore") restoreInput.click();
    if (action === "change-key") showLogin();
    if (action === "logout") {
      if (confirm("Выйти на этом устройстве? Ключ нужно будет ввести снова.")) logout();
    }
  });

  document.addEventListener("click", (event) => {
    if (!els.menuPop.hidden && !els.menuPop.contains(event.target) && !els.menuBtn.contains(event.target)) {
      toggleMenu(false);
    }
  });

  els.installBtn.addEventListener("click", async () => {
    if (!installPrompt) { toast("Откройте меню браузера → «Установить приложение»"); return; }
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    els.installBtn.hidden = true;
  });

  els.modal.addEventListener("click", (event) => {
    if (event.target === els.modal) closeModal();
  });
  els.modalClose.addEventListener("click", closeModal);
  els.cancelBtn.addEventListener("click", closeModal);
  els.editForm.addEventListener("submit", saveEdit);
  els.deleteBtn.addEventListener("click", deletePart);

  if (els.modelsList) {
    els.modelsList.addEventListener("click", (event) => {
      const edit = event.target.closest("[data-model-edit]");
      if (edit) {
        const row = edit.closest("[data-model-id]");
        if (row) startEditModel(row.dataset.modelId);
        return;
      }
      const modelDelete = event.target.closest("[data-model-delete]");
      if (modelDelete) {
        const row = modelDelete.closest("[data-model-id]");
        if (row) removeArchiveItem("model", row.dataset.modelId);
        return;
      }
      // «В работу»: название, цена, вес и время печати — в форму на вкладке «Работа».
      const use = event.target.closest("[data-model-use]");
      if (use) {
        const row = use.closest("[data-model-id]");
        const model = row && state.models.find((item) => item.id === row.dataset.modelId);
        if (model) useModelInAddForm(model);
        return;
      }
      // Ленивая подгрузка фото прямо в карточке.
      const loadBtn = event.target.closest("[data-load-model-photo]");
      if (loadBtn) {
        const row = loadBtn.closest("[data-model-id]");
        const model = row && state.models.find((item) => item.id === row.dataset.modelId);
        if (!model) return;
        loadBtn.disabled = true;
        loadModelPhoto(model.id).then((photo) => {
          if (photo) {
            model.photo = photo;
            model.hasPhoto = true;
            persistCache();
            renderArchive();
          } else {
            loadBtn.disabled = false;
            toast("Фото не найдено", true);
          }
        });
      }
    });
  }
  els.modelForm.addEventListener("submit", saveModel);
  els.modelCancel.addEventListener("click", resetModelForm);
  if (els.mPhotoBtn) els.mPhotoBtn.addEventListener("click", () => els.mPhotoInput.click());
  if (els.mPhotoInput) {
    els.mPhotoInput.addEventListener("change", async (event) => {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      if (!file.type.startsWith("image/")) { toast("Выберите изображение", true); return; }
      try {
        modelPhoto = await compressImage(file);
        renderModelPhotoPreview();
      } catch (error) {
        toast(error.message, true);
      }
      event.target.value = "";
    });
  }
  if (els.mPhotoUrlBtn) {
    els.mPhotoUrlBtn.addEventListener("click", () => {
      const url = prompt("Вставьте ссылку на картинку (https://…)");
      const clean = String(url || "").trim();
      if (!clean) return;
      if (!/^https?:\/\//i.test(clean)) { toast("Нужна ссылка, начинающаяся с http", true); return; }
      modelPhoto = clean;
      renderModelPhotoPreview();
      toast("Фото добавлено по ссылке");
    });
  }
  if (els.mPhotoPreview) {
    els.mPhotoPreview.addEventListener("click", (event) => {
      if (event.target.closest("[data-remove-m-photo]")) {
        modelPhoto = "";
        renderModelPhotoPreview();
      }
    });
  }

  // Фото пластика: файл или ссылка — как у моделей.
  if (els.plPhotoBtn) els.plPhotoBtn.addEventListener("click", () => els.plPhotoInput.click());
  if (els.plPhotoInput) {
    els.plPhotoInput.addEventListener("change", async (event) => {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      if (!file.type.startsWith("image/")) { toast("Выберите изображение", true); return; }
      try {
        plasticPhoto = await compressImage(file);
        renderPlasticPhotoPreview();
      } catch (error) {
        toast(error.message, true);
      }
      event.target.value = "";
    });
  }
  if (els.plPhotoUrlBtn) {
    els.plPhotoUrlBtn.addEventListener("click", () => {
      const url = prompt("Вставьте ссылку на картинку (https://…)");
      const clean = String(url || "").trim();
      if (!clean) return;
      if (!/^https?:\/\//i.test(clean)) { toast("Нужна ссылка, начинающаяся с http", true); return; }
      plasticPhoto = clean;
      renderPlasticPhotoPreview();
      toast("Фото добавлено по ссылке");
    });
  }
  if (els.plPhotoPreview) {
    els.plPhotoPreview.addEventListener("click", (event) => {
      if (event.target.closest("[data-remove-pl-photo]")) {
        plasticPhoto = "";
        renderPlasticPhotoPreview();
      }
    });
  }

  // Диктовка на вкладках «Модели» и «Пластики».
  if (els.mMic) els.mMic.addEventListener("click", () => { dictationTarget = "model"; toggleMic(); });
  if (els.plMic) els.plMic.addEventListener("click", () => { dictationTarget = "plastic"; toggleMic(); });

  // Модалка массового «В заказ».
  if (els.bulkOrderClose) els.bulkOrderClose.addEventListener("click", closeBulkOrder);
  if (els.bulkOrderForm) els.bulkOrderForm.addEventListener("submit", submitBulkOrder);
  if (els.bulkOrderModal) {
    els.bulkOrderModal.addEventListener("click", (event) => {
      if (event.target === els.bulkOrderModal) closeBulkOrder();
    });
  }

  // Фото по ссылке — обычная и для моделей.
  if (els.photoUrlBtn) els.photoUrlBtn.addEventListener("click", () => pickPhotoByUrl("add"));
  els.lightbox.addEventListener("click", closeLightbox);
  els.lightboxClose.addEventListener("click", closeLightbox);

  els.loginForm.addEventListener("submit", submitLogin);
  els.loginCancel.addEventListener("click", () => {
    if (!state.key) return;
    hideLogin();
    if (!state.parts.length) refresh({ quiet: true });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (!els.lightbox.hidden) { closeLightbox(); return; }
      if (els.bulkOrderModal && !els.bulkOrderModal.hidden) { closeBulkOrder(); return; }
      if (!els.modal.hidden) { closeModal(); return; }
      if (!els.menuPop.hidden) { toggleMenu(false); return; }
      if (!els.login.hidden && state.key) { hideLogin(); return; }
    }
    const tag = (event.target.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea" || tag === "select" || event.target.isContentEditable;
    if (!typing && event.key === "/") {
      event.preventDefault();
      switchTab("parts");
      els.search.focus();
    }
    if (!typing && (event.key === "n" || event.key === "т") && els.modal.hidden && els.login.hidden) {
      event.preventDefault();
      switchTab("parts");
      els.quickInput.focus();
    }
  });

  window.addEventListener("online", () => {
    syncRetryCount = 0;
    if (!state.key || !els.login.hidden) return;
    setSync("loading");
    refresh({ quiet: true });
  });
  window.addEventListener("offline", () => setSync("offline"));

  window.addEventListener("focus", autoRefresh);

  // На телефоне это главный сигнал «приложение снова на экране»: после
  // блокировки экрана focus может не приходить, а visibilitychange — да.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") autoRefresh();
  });

  // Возврат из кэша истории (кнопка «назад» на телефоне): таймеры и данные
  // могли устареть, пока страница была заморожена.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) autoRefresh();
  });

  setInterval(() => {
    if (document.visibilityState === "visible") autoRefresh();
  }, 60_000);
}

/* ── Запуск ──────────────────────────────────────────────── */

function init() {
  els = {
    syncStatus: $("#sync-status"),
    installBtn: $("#install-btn"),
    menuBtn: $("#menu-btn"),
    menuPop: $("#menu-pop"),
    quickInput: $("#quick-input"),
    micBtn: $("#mic-btn"),
    addBtn: $("#add-btn"),
    detailsToggle: $("#details-toggle"),
    details: $("#details"),
    preview: $("#parse-preview"),
    plasticChoice: $("#plastic-choice"),
    fQty: $("#f-qty"),
    fPrice: $("#f-price"),
    fMaterial: $("#f-material"),
    fColor: $("#f-color"),
    fPriority: $("#f-priority"),
    fOrder: $("#f-order"),
    fLink: $("#f-link"),
    fWeight: $("#f-weight"),
    fPrint: $("#f-print"),
    fNote: $("#f-note"),
    fPhoto: $("#f-photo"),
    photoBtn: $("#photo-btn"),
    photoUrlBtn: $("#photo-url-btn"),
    photoPreview: $("#photo-preview"),
    stats: $("#stats"),
    countNeeded: $("#count-needed"),
    countQueued: $("#count-queued"),
    countPrinting: $("#count-printing"),
    countDone: $("#count-done"),
    progressBar: $("#progress-bar"),
    progressText: $("#progress-text"),
    filterChips: $("#filter-chips"),
    listCount: $("#list-count"),
    listTotal: $("#list-total"),
    colorOptions: $("#color-options"),
    search: $("#search"),
    sort: $("#sort"),
    orderFilter: $("#order-filter"),
    selectAll: $("#select-all"),
    parts: $("#parts"),
    printList: $("#print-list"),
    printCount: $("#print-count"),
    printProgress: $("#print-progress"),
    printShowDone: $("#print-show-done"),
    bulkbar: $("#bulkbar"),
    bulkCount: $("#bulk-count"),
    toast: $("#toast"),
    modal: $("#modal"),
    modalClose: $("#modal-close"),
    editForm: $("#edit-form"),
    editPhoto: $("#edit-photo"),
    eName: $("#e-name"),
    eQty: $("#e-qty"),
    ePrinted: $("#e-printed"),
    ePrintedOf: $("#e-printed-of"),
    ePrice: $("#e-price"),
    eTotal: $("#e-total"),
    eMaterial: $("#e-material"),
    eColor: $("#e-color"),
    ePriority: $("#e-priority"),
    eStatus: $("#e-status"),
    eOrder: $("#e-order"),
    eLink: $("#e-link"),
    eWeight: $("#e-weight"),
    ePrint: $("#e-print"),
    eNote: $("#e-note"),
    eMeta: $("#e-meta"),
    cancelBtn: $("#cancel-btn"),
    deleteBtn: $("#delete-btn"),
    tabBadgeModels: $("#tab-badge-models"),
    tabBadgePrint: $("#tab-badge-print"),
    tabBadgePlastics: $("#tab-badge-plastics"),
    tabBadgeDictionary: $("#tab-badge-dictionary"),
    dictionaryForm: $("#dictionary-form"),
    dHeard: $("#d-heard"),
    dWritten: $("#d-written"),
    dictionaryList: $("#dictionary-list"),
    orderForm: $("#order-form"),
    orderCreate: $("#order-create"),
    orderCreateLabel: $("#order-create-label"),
    oTitle: $("#o-title"),
    oDue: $("#o-due"),
    oCancel: $("#o-cancel"),
    oSubmit: $("#o-submit"),
    ordersPanel: $(".orders-panel"),
    ordersActive: $("#orders-active"),
    ordersDone: $("#orders-done"),
    bulkOrderModal: $("#bulk-order-modal"),
    bulkOrderClose: $("#bulk-order-close"),
    bulkOrderCount: $("#bulk-order-count"),
    bulkOrderForm: $("#bulk-order-form"),
    bulkOrderNew: $("#bulk-order-new"),
    bulkOrderExisting: $("#bulk-order-existing"),
    bulkOrderDue: $("#bulk-order-due"),
    plasticForm: $("#plastic-form"),
    plName: $("#pl-name"),
    plColor: $("#pl-color"),
    plHex: $("#pl-hex"),
    plPrice: $("#pl-price"),
    plManufacturer: $("#pl-manufacturer"),
    plLink: $("#pl-link"),
    plNote: $("#pl-note"),
    plPhotoBtn: $("#pl-photo-btn"),
    plPhotoUrlBtn: $("#pl-photo-url-btn"),
    plPhotoInput: $("#pl-photo"),
    plPhotoPreview: $("#pl-photo-preview"),
    plCancel: $("#pl-cancel"),
    plSubmit: $("#pl-submit"),
    plasticsList: $("#plastics-list"),
    modelForm: $("#model-form"),
    modelCancel: $("#model-cancel"),
    modelSubmit: $("#model-submit"),
    mName: $("#m-name"),
    mPrice: $("#m-price"),
    mLink: $("#m-link"),
    mWeight: $("#m-weight"),
    mPrint: $("#m-print"),
    mPhotoBtn: $("#m-photo-btn"),
    mPhotoUrlBtn: $("#m-photo-url-btn"),
    mPhotoInput: $("#m-photo"),
    mPhotoPreview: $("#m-photo-preview"),
    mMic: $("#m-mic"),
    plMic: $("#pl-mic"),
    modelsList: $("#models-list"),
    modelsSearch: $("#models-search"),
    modelsPager: $("#models-pager"),
    login: $("#login"),
    loginForm: $("#login-form"),
    keyInput: $("#key-input"),
    loginError: $("#login-error"),
    loginCancel: $("#login-cancel"),
    loginSubmit: $("#login-form button[type=submit]"),
    lightbox: $("#lightbox"),
    lightboxImg: $("#lightbox-img"),
    lightboxClose: $("#lightbox-close"),
  };

  restoreInput = document.createElement("input");
  restoreInput.type = "file";
  restoreInput.accept = "application/json,.json";
  restoreInput.hidden = true;
  document.body.append(restoreInput);
  restoreInput.addEventListener("change", (event) => {
    importJson(event.target.files[0]);
    event.target.value = "";
  });

  initTheme();
  bind();
  switchTab(state.tab);
  renderDatalists();
  renderArchive();
  renderPlastics();
  renderOrderOptions();
  render();
  setSync("loading");

  if (state.key) {
    restoreCache();
    refresh({ quiet: true });
  } else {
    showLogin(true);
  }

  registerServiceWorker();
  setupInstall();
  try { navigator.storage?.persist?.(); } catch {}
  window.__ppReady = true;
  const bootError = document.getElementById("boot-error");
  if (bootError) bootError.hidden = true;
}

// Скрипт может загрузиться как обычный <script> или позже, через загрузчик
// с повторами. Во втором случае DOM уже готов — запускаем сразу.
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
