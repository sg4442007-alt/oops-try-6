/*
 * ChronoVault — Digital Time Capsule Web Application
 *
 * Runs 100% client-side (ready for GitHub Pages) using IndexedDB for local
 * persistence of capsules, text messages, photos, videos, and lifecycle events.
 *
 * Note: The date lock is enforced by browser application logic and is NOT encryption.
 */

"use strict";

const DATE_LOCK_NOTICE =
  "Note: The date lock is enforced by application logic only and is NOT encryption.";

const PHOTO_EXTENSIONS = [".jpg", ".png", ".gif", ".webp"];
const VIDEO_EXTENSIONS = [".mp4", ".mov", ".avi", ".mkv", ".webm"];

// ---------------------------------------------------------------------------
// Date Utilities (local calendar date safe, avoids UTC timezone drift)
// ---------------------------------------------------------------------------

function getLocalTodayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseISODateParts(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function daysBetweenISO(startISO, endISO) {
  const a = parseISODateParts(startISO);
  const b = parseISODateParts(endISO);
  if (!a || !b) return 0;
  const utcA = Date.UTC(a.year, a.month - 1, a.day);
  const utcB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((utcB - utcA) / 86400000);
}

function getCountdownParts(openDateISO) {
  const parts = parseISODateParts(openDateISO);
  if (!parts) return { locked: false, days: 0, text: "Ready to open" };
  const todayISO = getLocalTodayISO();
  if (todayISO >= openDateISO) {
    return { locked: false, days: 0, text: "Ready to open now" };
  }
  const targetLocal = new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0);
  const diffMs = Math.max(0, targetLocal.getTime() - Date.now());
  const daysLeft = daysBetweenISO(todayISO, openDateISO);
  const totalSec = Math.floor(diffMs / 1000);
  const hrs = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return {
    locked: true,
    days: daysLeft,
    text: `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left (${String(hrs).padStart(
      2,
      "0"
    )}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s)`,
  };
}

function getFileExtension(filename) {
  const name = String(filename || "");
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function generateId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  return `cap_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("Failed to read file."));
    reader.readAsDataURL(blob);
  });
}

function dataURLToBlob(dataUrl) {
  const parts = String(dataUrl).split(",");
  if (parts.length !== 2) {
    throw new Error("Invalid embedded media data URL.");
  }
  const mimeMatch = /data:([^;]+);base64/.exec(parts[0]);
  const mime = mimeMatch ? mimeMatch[1] : "application/octet-stream";
  const binary = atob(parts[1]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

// ---------------------------------------------------------------------------
// Custom Exceptions
// ---------------------------------------------------------------------------

class CapsuleLockedError extends Error {
  constructor(openDate, daysRemaining) {
    const unit = daysRemaining === 1 ? "day" : "days";
    super(`Capsule is locked until ${openDate} (${daysRemaining} ${unit} left).`);
    this.name = "CapsuleLockedError";
    this.openDate = openDate;
    this.daysRemaining = daysRemaining;
  }
}

class CapsuleAlreadySealedError extends Error {
  constructor(capsuleName) {
    super(`Capsule '${capsuleName}' is already sealed and cannot be modified.`);
    this.name = "CapsuleAlreadySealedError";
    this.capsuleName = capsuleName;
  }
}

// ---------------------------------------------------------------------------
// OOP Item Hierarchy (Inheritance & Polymorphism)
// ---------------------------------------------------------------------------

class CapsuleItem {
  constructor(label = "", createdAt = null) {
    if (new.target === CapsuleItem) {
      throw new TypeError("CapsuleItem is abstract and cannot be instantiated directly.");
    }
    this.label = String(label || "").trim();
    this.createdAt = createdAt || new Date().toISOString();
  }

  reveal() {
    throw new Error("Subclasses must implement reveal().");
  }

  toRecord() {
    throw new Error("Subclasses must implement toRecord().");
  }

  async toPortableJSON() {
    return this.toRecord();
  }

  supportsExternalView() {
    return false;
  }

  static fromRecord(record) {
    switch (record.type) {
      case "text":
        return new TextItem(record.message, record.title || "", record.createdAt);
      case "photo":
        return PhotoItem.fromStored(record);
      case "video":
        return VideoItem.fromStored(record);
      default:
        throw new Error(`Unsupported item type: ${record.type}`);
    }
  }
}

class TextItem extends CapsuleItem {
  constructor(message, title = "", createdAt = null) {
    const clean = String(message || "").trim();
    if (!clean) {
      throw new Error("Text message cannot be empty.");
    }
    super(title, createdAt);
    this.type = "text";
    this.message = clean;
  }

  reveal() {
    return {
      type: "text",
      heading: this.label || "Text Message",
      body: this.message,
      createdAt: this.createdAt,
    };
  }

  toRecord() {
    return {
      type: "text",
      title: this.label,
      message: this.message,
      createdAt: this.createdAt,
    };
  }
}

class MediaItem extends CapsuleItem {
  constructor(file, caption = "", createdAt = null, storedMeta = null) {
    super(caption, createdAt);
    if (new.target === MediaItem) {
      throw new TypeError("MediaItem is abstract and cannot be instantiated directly.");
    }

    if (storedMeta) {
      this.fileName = storedMeta.fileName;
      this.mimeType = storedMeta.mimeType || "";
      this.size = Number(storedMeta.size || 0);
      this.blob = storedMeta.blob || null;
      this.externalRef = storedMeta.externalRef || null;
      return;
    }

    if (!(file instanceof Blob)) {
      throw new Error("Please select a valid file.");
    }
    const name = file.name || "media";
    const ext = getFileExtension(name);
    const allowed = this.constructor.SUPPORTED_EXTENSIONS;
    if (!allowed.includes(ext)) {
      throw new Error(
        `Unsupported ${this.constructor.MEDIA_LABEL.toLowerCase()} format '${
          ext || "(none)"
        }'. Supported: ${allowed.join(", ")}`
      );
    }

    this.fileName = name;
    this.mimeType = file.type || "";
    this.size = file.size;
    this.blob = file;
    this.externalRef = null;
  }

  supportsExternalView() {
    return Boolean(this.blob);
  }

  reveal() {
    return {
      type: this.type,
      heading: this.fileName,
      caption: this.label,
      size: this.size,
      mimeType: this.mimeType,
      blob: this.blob,
      externalRef: this.externalRef,
      createdAt: this.createdAt,
    };
  }

  toRecord() {
    return {
      type: this.type,
      fileName: this.fileName,
      mimeType: this.mimeType,
      size: this.size,
      caption: this.label,
      blob: this.blob,
      externalRef: this.externalRef,
      createdAt: this.createdAt,
    };
  }

  async toPortableJSON() {
    const base = {
      type: this.type,
      original_name: this.fileName,
      mime_type: this.mimeType,
      size: this.size,
      caption: this.label,
      created_at: this.createdAt,
    };
    if (this.blob) {
      base.data_url = await blobToDataURL(this.blob);
    } else if (this.externalRef) {
      base.relative_path = this.externalRef;
    }
    return base;
  }
}

class PhotoItem extends MediaItem {
  static SUPPORTED_EXTENSIONS = PHOTO_EXTENSIONS;
  static MEDIA_LABEL = "Photo";

  constructor(file, caption = "", createdAt = null, storedMeta = null) {
    super(file, caption, createdAt, storedMeta);
    this.type = "photo";
  }

  static fromStored(record) {
    return new PhotoItem(null, record.caption || "", record.createdAt, {
      fileName: record.fileName || record.original_name || "photo",
      mimeType: record.mimeType || record.mime_type || "image/png",
      size: record.size || (record.blob ? record.blob.size : 0),
      blob: record.blob || null,
      externalRef: record.externalRef || record.relative_path || null,
    });
  }
}

class VideoItem extends MediaItem {
  static SUPPORTED_EXTENSIONS = VIDEO_EXTENSIONS;
  static MEDIA_LABEL = "Video";

  constructor(file, caption = "", createdAt = null, storedMeta = null) {
    super(file, caption, createdAt, storedMeta);
    this.type = "video";
  }

  static fromStored(record) {
    return new VideoItem(null, record.caption || "", record.createdAt, {
      fileName: record.fileName || record.original_name || "video",
      mimeType: record.mimeType || record.mime_type || "video/mp4",
      size: record.size || (record.blob ? record.blob.size : 0),
      blob: record.blob || null,
      externalRef: record.externalRef || record.relative_path || null,
    });
  }
}

// ---------------------------------------------------------------------------
// TimeCapsule Class (Encapsulation with private fields)
// ---------------------------------------------------------------------------

class TimeCapsule {
  #id;
  #name;
  #owner;
  #recipient;
  #openDate;
  #letter;
  #items;
  #sealed;
  #createdAt;
  #sealedAt;
  #cloudItemCount;

  constructor({
    id = null,
    name,
    owner,
    recipient = "",
    openDate,
    letter = "",
    allowNonFutureDate = false,
    sealed = false,
    createdAt = null,
    sealedAt = null,
    cloudItemCount = null,
  }) {
    const cleanName = String(name || "").trim();
    const cleanOwner = String(owner || "").trim();
    if (!cleanName) throw new Error("Capsule name cannot be empty.");
    if (!cleanOwner) throw new Error("Owner name cannot be empty.");
    if (!parseISODateParts(openDate)) {
      throw new Error("Open date must be a valid YYYY-MM-DD date.");
    }
    if (!allowNonFutureDate && openDate <= getLocalTodayISO()) {
      throw new Error(`Open date (${openDate}) must be after today.`);
    }

    const cleanRecipient = String(recipient || "").trim() || cleanOwner;
    this.#id = id || generateId();
    this.#name = cleanName;
    this.#owner = cleanOwner;
    this.#recipient = cleanRecipient;
    this.#openDate = openDate;
    this.#letter = String(letter || "").trim();
    this.#items = [];
    this.#sealed = Boolean(sealed);
    this.#createdAt = createdAt || new Date().toISOString();
    this.#sealedAt = sealedAt || null;
    this.#cloudItemCount =
      cloudItemCount !== null && cloudItemCount !== undefined
        ? Number(cloudItemCount)
        : null;
  }

  get id() {
    return this.#id;
  }
  get name() {
    return this.#name;
  }
  get owner() {
    return this.#owner;
  }
  get recipient() {
    return this.#recipient;
  }
  get openDate() {
    return this.#openDate;
  }
  get isSealed() {
    return this.#sealed;
  }
  get isLocked() {
    return getLocalTodayISO() < this.#openDate;
  }
  get daysUntilOpen() {
    return Math.max(0, daysBetweenISO(getLocalTodayISO(), this.#openDate));
  }
  get itemCount() {
    return this.#cloudItemCount !== null
      ? this.#cloudItemCount
      : this.#items.length;
  }
  get createdAt() {
    return this.#createdAt;
  }
  get sealedAt() {
    return this.#sealedAt;
  }

  addItem(item) {
    if (this.#sealed) {
      throw new CapsuleAlreadySealedError(this.#name);
    }
    if (!(item instanceof CapsuleItem)) {
      throw new TypeError("Only CapsuleItem instances can be added.");
    }
    this.#items.push(item);
  }

  removeItemAt(index) {
    if (this.#sealed) {
      throw new CapsuleAlreadySealedError(this.#name);
    }
    if (index >= 0 && index < this.#items.length) {
      this.#items.splice(index, 1);
    }
  }

  getDraftSummaries() {
    if (this.#sealed) {
      throw new CapsuleAlreadySealedError(this.#name);
    }
    return this.#items.map((item) => item.reveal());
  }

  seal() {
    if (this.#sealed) {
      throw new CapsuleAlreadySealedError(this.#name);
    }
    this.#sealed = true;
    this.#sealedAt = new Date().toISOString();
    return this.toStorageRecord();
  }

  open() {
    if (this.isLocked) {
      throw new CapsuleLockedError(this.#openDate, this.daysUntilOpen);
    }
    return Object.freeze({
      letter: this.#letter,
      items: Object.freeze([...this.#items]),
    });
  }

  toStorageRecord() {
    return {
      id: this.#id,
      name: this.#name,
      owner: this.#owner,
      recipient: this.#recipient,
      openDate: this.#openDate,
      letter: this.#letter,
      sealed: this.#sealed,
      createdAt: this.#createdAt,
      sealedAt: this.#sealedAt,
      items: this.#items.map((item) => item.toRecord()),
    };
  }

  async toPortableBundle() {
    const portableItems = await Promise.all(
      this.#items.map((item) => item.toPortableJSON())
    );
    return {
      format: "chronovault-capsule-v1",
      name: this.#name,
      owner: this.#owner,
      recipient: this.#recipient,
      open_date: this.#openDate,
      sealed: true,
      sealed_at: this.#sealedAt || new Date().toISOString(),
      security_note: DATE_LOCK_NOTICE,
      letter: this.#letter,
      items: portableItems,
    };
  }

  static fromStorageRecord(record) {
    const capsule = new TimeCapsule({
      id: record.id,
      name: record.name,
      owner: record.owner,
      recipient: record.recipient,
      openDate: record.openDate,
      letter: record.letter || "",
      allowNonFutureDate: true,
      sealed: false,
      createdAt: record.createdAt,
      sealedAt: record.sealedAt,
    });

    for (const rawItem of record.items || []) {
      capsule.addItem(CapsuleItem.fromRecord(rawItem));
    }
    capsule.#sealed = Boolean(record.sealed);
    return capsule;
  }

  static fromPortableJSON(raw) {
    if (!raw || typeof raw !== "object") {
      throw new Error("Invalid capsule JSON file.");
    }
    const openDate = raw.open_date || raw.openDate;
    const capsule = new TimeCapsule({
      name: raw.name,
      owner: raw.owner,
      recipient: raw.recipient || raw.owner,
      openDate,
      letter: raw.letter || "",
      allowNonFutureDate: true,
      sealed: false,
      createdAt: raw.created_at || raw.createdAt || new Date().toISOString(),
      sealedAt: raw.sealed_at || raw.sealedAt || new Date().toISOString(),
    });

    const items = Array.isArray(raw.items) ? raw.items : [];
    for (const entry of items) {
      if (entry.type === "text") {
        capsule.addItem(
          new TextItem(
            entry.message,
            entry.title || "",
            entry.created_at || entry.createdAt || null
          )
        );
      } else if (entry.type === "photo" || entry.type === "video") {
        const blob = entry.data_url ? dataURLToBlob(entry.data_url) : null;
        const stored = {
          fileName: entry.original_name || entry.fileName || `${entry.type}_item`,
          mimeType: entry.mime_type || entry.mimeType || (blob ? blob.type : ""),
          size: entry.size || (blob ? blob.size : 0),
          blob,
          externalRef: entry.relative_path || null,
          caption: entry.caption || "",
          createdAt: entry.created_at || entry.createdAt || null,
        };
        capsule.addItem(
          entry.type === "photo"
            ? PhotoItem.fromStored(stored)
            : VideoItem.fromStored(stored)
        );
      } else {
        throw new Error(`Unsupported item type in imported file: ${entry.type}`);
      }
    }

    capsule.#sealed = true;
    return capsule;
  }
}

// ---------------------------------------------------------------------------
// IndexedDB Storage Layer
// ---------------------------------------------------------------------------

class VaultDatabase {
  constructor(dbName = "chrono_vault_db", version = 1) {
    this.dbName = dbName;
    this.version = version;
    this.db = null;
  }

  async init() {
    if (this.db) return this.db;
    if (!("indexedDB" in window)) {
      throw new Error("IndexedDB is not supported in this browser.");
    }

    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, this.version);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains("capsules")) {
          const capStore = db.createObjectStore("capsules", { keyPath: "id" });
          capStore.createIndex("by_open_date", "openDate", { unique: false });
        }
        if (!db.objectStoreNames.contains("events")) {
          const evStore = db.createObjectStore("events", {
            keyPath: "id",
            autoIncrement: true,
          });
          evStore.createIndex("by_capsule", "capsuleId", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB."));
    });
    return this.db;
  }

  async saveCapsule(capsule, eventNote = "Capsule sealed.") {
    const db = await this.init();
    const record = capsule.toStorageRecord();

    await new Promise((resolve, reject) => {
      const tx = db.transaction(["capsules", "events"], "readwrite");
      tx.objectStore("capsules").put(record);
      tx.objectStore("events").add({
        capsuleId: record.id,
        eventType: "SEALED",
        eventAt: new Date().toISOString(),
        details: `${eventNote} (${record.items.length} item(s))`,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Failed to save capsule."));
    });
    return record;
  }

  async listCapsules() {
    const db = await this.init();
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction("capsules", "readonly");
      const req = tx.objectStore("capsules").getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    records.sort((a, b) => a.openDate.localeCompare(b.openDate));
    return records.map((rec) => TimeCapsule.fromStorageRecord(rec));
  }

  async getCapsule(id) {
    const db = await this.init();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction("capsules", "readonly");
      const req = tx.objectStore("capsules").get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    return record ? TimeCapsule.fromStorageRecord(record) : null;
  }

  async logEvent(capsuleId, eventType, details) {
    const db = await this.init();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("events", "readwrite");
      tx.objectStore("events").add({
        capsuleId,
        eventType,
        eventAt: new Date().toISOString(),
        details: details || "",
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getEvents(capsuleId) {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("events", "readonly");
      const idx = tx.objectStore("events").index("by_capsule");
      const req = idx.getAll(capsuleId);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async deleteCapsule(capsuleId) {
    const db = await this.init();
    const events = await this.getEvents(capsuleId);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["capsules", "events"], "readwrite");
      tx.objectStore("capsules").delete(capsuleId);
      const evStore = tx.objectStore("events");
      for (const ev of events) {
        evStore.delete(ev.id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

// ---------------------------------------------------------------------------
// Supabase Cloud Storage Client (REST + Auth + Storage)
// ---------------------------------------------------------------------------

class SupabaseVaultClient {
  static SESSION_KEY = "chronovault_supabase_session";

  constructor() {
    this.url = "";
    this.publishableKey = "";
    this.session = null;
  }

  configure(url, publishableKey) {
    this.url = String(url || "").replace(/\/+$/, "");
    this.publishableKey = String(publishableKey || "").trim();
    this._restoreSession();
  }

  get isConfigured() {
    return Boolean(this.url && this.publishableKey);
  }

  get isAuthenticated() {
    return Boolean(this.isConfigured && this.session && this.session.access_token);
  }

  get userEmail() {
    return this.session?.user?.email || "";
  }

  get userId() {
    return this.session?.user?.id || "";
  }

  _restoreSession() {
    try {
      const raw = window.localStorage.getItem(SupabaseVaultClient.SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.access_token && parsed.user?.id) {
        this.session = parsed;
      }
    } catch {
      this.session = null;
    }
  }

  _saveSession(session) {
    this.session = session;
    try {
      if (session) {
        window.localStorage.setItem(
          SupabaseVaultClient.SESSION_KEY,
          JSON.stringify(session)
        );
      } else {
        window.localStorage.removeItem(SupabaseVaultClient.SESSION_KEY);
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  _headers(extra = {}) {
    return {
      apikey: this.publishableKey,
      Authorization: `Bearer ${this.session?.access_token || this.publishableKey}`,
      ...extra,
    };
  }

  async _fetchJSON(path, options = {}) {
    const resp = await fetch(`${this.url}${path}`, {
      ...options,
      headers: this._headers(options.headers || {}),
    });
    const text = await resp.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = { message: text };
    }
    if (!resp.ok) {
      if (resp.status === 401) {
        this._saveSession(null);
      }
      const msg =
        payload?.error_description ||
        payload?.message ||
        payload?.msg ||
        payload?.error ||
        `Supabase request failed (${resp.status})`;
      throw new Error(msg);
    }
    return payload;
  }

  async signIn(email, password) {
    const data = await this._fetchJSON("/auth/v1/token?grant_type=password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email.trim(), password }),
    });
    this._saveSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      user: data.user,
    });
    return this.session;
  }

  async signUp(email, password) {
    const data = await this._fetchJSON("/auth/v1/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email.trim(), password }),
    });
    if (data && data.access_token && data.user) {
      this._saveSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        user: data.user,
      });
      return { confirmed: true };
    }
    return { confirmed: false };
  }

  signOut() {
    this._saveSession(null);
  }

  async listCapsules() {
    const rows = await this._fetchJSON("/rest/v1/rpc/list_my_capsules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    return (rows || []).map(
      (r) =>
        new TimeCapsule({
          id: r.id,
          name: r.name,
          owner: r.owner_name,
          recipient: r.recipient_name,
          openDate: r.open_date,
          allowNonFutureDate: true,
          sealed: Boolean(r.is_sealed),
          createdAt: r.created_at,
          sealedAt: r.sealed_at,
          cloudItemCount: Number(r.item_count || 0),
        })
    );
  }

  async saveCapsule(capsule, eventNote = "Created and sealed in browser.") {
    const record = capsule.toStorageRecord();
    const createdRows = await this._fetchJSON("/rest/v1/capsules", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        name: record.name,
        owner_name: record.owner,
        recipient_name: record.recipient,
        open_date: record.openDate,
        letter: record.letter,
        is_sealed: false,
      }),
    });
    const created = createdRows[0];
    const capsuleId = created.id;

    for (let idx = 0; idx < record.items.length; idx += 1) {
      const item = record.items[idx];
      if (item.type === "text") {
        await this._fetchJSON("/rest/v1/capsule_items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            capsule_id: capsuleId,
            item_type: "text",
            label: item.title || "",
            message: item.message,
          }),
        });
      } else {
        if (!item.blob) continue;
        const safeFile = item.fileName.replace(/[^A-Za-z0-9._-]+/g, "_");
        const storagePath = `${this.userId}/${capsuleId}/${idx}_${safeFile}`;
        const uploadResp = await fetch(
          `${this.url}/storage/v1/object/capsule-media/${storagePath}`,
          {
            method: "POST",
            headers: this._headers({
              "Content-Type": item.mimeType || "application/octet-stream",
              "x-upsert": "true",
            }),
            body: item.blob,
          }
        );
        if (!uploadResp.ok) {
          throw new Error(`Media upload failed (${uploadResp.status}).`);
        }
        await this._fetchJSON("/rest/v1/capsule_items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            capsule_id: capsuleId,
            item_type: item.type,
            label: item.caption || "",
            storage_path: storagePath,
            original_filename: item.fileName,
            mime_type: item.mimeType || "",
            file_size_bytes: item.size || 0,
          }),
        });
      }
    }

    await this._fetchJSON(`/rest/v1/capsules?id=eq.${encodeURIComponent(capsuleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ is_sealed: true }),
    });

    await this._fetchJSON("/rest/v1/capsule_events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        capsule_id: capsuleId,
        event_type: "SEALED",
        details: `${eventNote} (${record.items.length} item(s))`,
      }),
    });

    return capsuleId;
  }

  async openCapsule(capsuleSummary) {
    try {
      const data = await this._fetchJSON("/rest/v1/rpc/open_capsule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ p_capsule_id: capsuleSummary.id }),
      });

      const items = [];
      for (const entry of data.items || []) {
        if (entry.item_type === "text") {
          items.push(new TextItem(entry.message, entry.label || "", entry.created_at));
        } else {
          let blob = null;
          if (entry.storage_path) {
            const mediaResp = await fetch(
              `${this.url}/storage/v1/object/authenticated/capsule-media/${entry.storage_path}`,
              { headers: this._headers() }
            );
            if (mediaResp.ok) {
              blob = await mediaResp.blob();
            }
          }
          const meta = {
            fileName: entry.original_filename || "media",
            mimeType: entry.mime_type || (blob ? blob.type : ""),
            size: entry.file_size_bytes || (blob ? blob.size : 0),
            blob,
            externalRef: entry.storage_path,
            caption: entry.label || "",
            createdAt: entry.created_at,
          };
          items.push(
            entry.item_type === "photo"
              ? PhotoItem.fromStored(meta)
              : VideoItem.fromStored(meta)
          );
        }
      }

      const events = await this._fetchJSON(
        `/rest/v1/capsule_events?capsule_id=eq.${encodeURIComponent(
          capsuleSummary.id
        )}&order=event_at.asc`
      );

      return {
        contents: Object.freeze({
          letter: data.letter || "",
          items: Object.freeze(items),
        }),
        events: (events || []).map((ev) => ({
          eventType: ev.event_type,
          eventAt: ev.event_at,
          details: ev.details,
        })),
      };
    } catch (err) {
      if (String(err.message || "").toLowerCase().includes("locked until")) {
        throw new CapsuleLockedError(
          capsuleSummary.openDate,
          capsuleSummary.daysUntilOpen
        );
      }
      throw err;
    }
  }

  async deleteCapsule(capsuleId) {
    await this._fetchJSON(
      `/rest/v1/capsules?id=eq.${encodeURIComponent(capsuleId)}`,
      { method: "DELETE" }
    );
  }
}

// ---------------------------------------------------------------------------
// Application Controller & UI Rendering
// ---------------------------------------------------------------------------

const vaultDb = new VaultDatabase();
const cloudClient = new SupabaseVaultClient();

const state = {
  capsules: [],
  filter: "all",
  search: "",
  draftItems: [],
  pendingPhotoFile: null,
  pendingVideoFile: null,
  activeModalCapsuleId: null,
  objectUrls: [],
  countdownTimerId: null,
};

function clearObjectUrls() {
  for (const url of state.objectUrls) {
    URL.revokeObjectURL(url);
  }
  state.objectUrls = [];
}

function trackObjectUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.objectUrls.push(url);
  return url;
}

function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  const toast = document.createElement("div");
  toast.className = `toast is-${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4200);
}

function switchView(target) {
  document.querySelectorAll(".view-section").forEach((sec) => {
    sec.classList.toggle("is-active", sec.id === `view-${target}`);
  });
  document.querySelectorAll(".nav-tab[data-view-target]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.viewTarget === target);
  });
}

function updateCloudUI() {
  const btn = document.getElementById("cloud-auth-btn");
  const label = document.getElementById("cloud-btn-label");
  const signedOutPanel = document.getElementById("cloud-signed-out-panel");
  const signedInPanel = document.getElementById("cloud-signed-in-panel");
  const userBanner = document.getElementById("cloud-user-banner");

  if (!cloudClient.isConfigured) {
    btn.classList.add("hidden");
    return;
  }
  btn.classList.remove("hidden");

  if (cloudClient.isAuthenticated) {
    btn.classList.add("is-connected");
    label.textContent = `Cloud: ${cloudClient.userEmail}`;
    signedOutPanel.classList.add("hidden");
    signedInPanel.classList.remove("hidden");
    userBanner.textContent = `Signed in as ${cloudClient.userEmail}`;
  } else {
    btn.classList.remove("is-connected");
    label.textContent = "Cloud Sign In";
    signedOutPanel.classList.remove("hidden");
    signedInPanel.classList.add("hidden");
  }
}

function openModal(modalId) {
  const modal = document.getElementById(modalId);
  modal.classList.remove("hidden");
}

function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  modal.classList.add("hidden");
  if (modalId === "media-modal") {
    const stage = document.getElementById("media-modal-stage");
    stage.innerHTML = "";
  }
  if (modalId === "opened-modal") {
    clearObjectUrls();
  }
}

function renderDraftItems() {
  const list = document.getElementById("draft-items-list");
  const empty = document.getElementById("draft-items-empty");
  const badge = document.getElementById("draft-item-count");

  badge.textContent = `${state.draftItems.length} ${
    state.draftItems.length === 1 ? "item" : "items"
  }`;
  list.innerHTML = "";
  empty.classList.toggle("hidden", state.draftItems.length > 0);

  state.draftItems.forEach((item, index) => {
    const info = item.reveal();
    const li = document.createElement("li");
    li.className = "draft-item";

    const left = document.createElement("div");
    left.className = "draft-item-info";

    const title = document.createElement("strong");
    title.textContent = `[${info.type.toUpperCase()}] ${info.heading}`;
    const sub = document.createElement("span");
    if (info.type === "text") {
      sub.textContent =
        info.body.length > 65 ? `${info.body.slice(0, 65)}...` : info.body;
    } else {
      sub.textContent = `${formatBytes(info.size)}${
        info.caption ? ` • ${info.caption}` : ""
      }`;
    }

    left.appendChild(title);
    left.appendChild(sub);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn btn-danger btn-sm";
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", () => {
      state.draftItems.splice(index, 1);
      renderDraftItems();
    });

    li.appendChild(left);
    li.appendChild(removeBtn);
    list.appendChild(li);
  });
}

function renderVault() {
  const grid = document.getElementById("vault-grid");
  const emptyState = document.getElementById("vault-empty");
  const countBadge = document.getElementById("vault-count-badge");

  countBadge.textContent = String(state.capsules.length);

  const query = state.search.trim().toLowerCase();
  const filtered = state.capsules.filter((cap) => {
    const matchesFilter =
      state.filter === "all" ||
      (state.filter === "locked" && cap.isLocked) ||
      (state.filter === "ready" && !cap.isLocked);
    if (!matchesFilter) return false;
    if (!query) return true;
    return (
      cap.name.toLowerCase().includes(query) ||
      cap.owner.toLowerCase().includes(query) ||
      cap.recipient.toLowerCase().includes(query)
    );
  });

  grid.innerHTML = "";
  emptyState.classList.toggle("hidden", filtered.length > 0);

  for (const cap of filtered) {
    const card = document.createElement("article");
    card.className = "capsule-card";

    const top = document.createElement("div");
    top.className = "capsule-card-top";

    const title = document.createElement("h3");
    title.textContent = cap.name;

    const pill = document.createElement("span");
    pill.className = `status-pill ${cap.isLocked ? "status-locked" : "status-ready"}`;
    pill.textContent = cap.isLocked ? "Locked" : "Ready";

    top.appendChild(title);
    top.appendChild(pill);

    const meta = document.createElement("div");
    meta.className = "capsule-meta";

    const row1 = document.createElement("div");
    row1.innerHTML = "From: <strong></strong> &rarr; To: <strong></strong>";
    const strongs = row1.querySelectorAll("strong");
    strongs[0].textContent = cap.owner;
    strongs[1].textContent = cap.recipient;

    const row2 = document.createElement("div");
    row2.innerHTML = "Open Date: <strong></strong> &bull; Items: <strong></strong>";
    const strongs2 = row2.querySelectorAll("strong");
    strongs2[0].textContent = cap.openDate;
    strongs2[1].textContent = String(cap.itemCount);

    meta.appendChild(row1);
    meta.appendChild(row2);

    const countdown = document.createElement("div");
    const cd = getCountdownParts(cap.openDate);
    countdown.className = `countdown-chip ${cd.locked ? "" : "is-ready"}`;
    countdown.dataset.countdownDate = cap.openDate;
    countdown.textContent = cd.text;

    const actions = document.createElement("div");
    actions.className = "capsule-card-actions";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-primary btn-sm btn-open";
    openBtn.textContent = cap.isLocked ? "Inspect Lock" : "Open Capsule";
    openBtn.addEventListener("click", () => handleOpenCapsule(cap.id));

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "btn btn-secondary btn-sm";
    exportBtn.textContent = "Export";
    exportBtn.addEventListener("click", () => handleExportCapsule(cap.id));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger btn-sm";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => handleDeleteCapsule(cap.id));

    actions.appendChild(openBtn);
    actions.appendChild(exportBtn);
    actions.appendChild(delBtn);

    card.appendChild(top);
    card.appendChild(meta);
    card.appendChild(countdown);
    card.appendChild(actions);
    grid.appendChild(card);
  }
}

function updateLiveCountdowns() {
  document.querySelectorAll("[data-countdown-date]").forEach((el) => {
    const cd = getCountdownParts(el.dataset.countdownDate);
    el.textContent = cd.text;
    el.classList.toggle("is-ready", !cd.locked);
  });
}

async function refreshVault() {
  if (cloudClient.isAuthenticated) {
    try {
      state.capsules = await cloudClient.listCapsules();
    } catch (err) {
      showToast(`Cloud load error: ${err.message}`, "error");
      state.capsules = [];
    }
  } else {
    state.capsules = await vaultDb.listCapsules();
  }
  renderVault();
}

async function handleOpenCapsule(capsuleId) {
  if (cloudClient.isAuthenticated) {
    const cap = state.capsules.find((c) => c.id === capsuleId);
    if (!cap) {
      showToast("Capsule not found.", "error");
      await refreshVault();
      return;
    }
    state.activeModalCapsuleId = cap.id;
    try {
      const { contents, events } = await cloudClient.openCapsule(cap);
      state.activeOpenedCloudCapsule = { cap, contents };
      showOpenedModal(cap, contents, events);
    } catch (err) {
      if (err instanceof CapsuleLockedError) {
        showLockedModal(cap, err);
      } else {
        showToast(err.message || "Could not open cloud capsule.", "error");
      }
    }
    return;
  }

  const cap = await vaultDb.getCapsule(capsuleId);
  if (!cap) {
    showToast("Capsule not found in database.", "error");
    await refreshVault();
    return;
  }
  state.activeModalCapsuleId = cap.id;

  try {
    const contents = cap.open();
    await vaultDb.logEvent(cap.id, "OPENED", "Capsule opened in browser.");
    const events = await vaultDb.getEvents(cap.id);
    showOpenedModal(cap, contents, events);
  } catch (err) {
    if (err instanceof CapsuleLockedError) {
      await vaultDb.logEvent(cap.id, "OPEN_REFUSED", err.message);
      showLockedModal(cap, err);
    } else {
      showToast(err.message || "Could not open capsule.", "error");
    }
  }
}

function showLockedModal(cap, lockedErr) {
  document.getElementById("locked-modal-name").textContent = cap.name;
  const cd = getCountdownParts(cap.openDate);
  document.getElementById("locked-countdown-box").textContent = cd.text;
  document.getElementById("locked-modal-message").textContent =
    `${lockedErr.message} Contents stay hidden until ${cap.openDate}.`;
  openModal("locked-modal");
}

function showOpenedModal(cap, contents, events) {
  clearObjectUrls();
  document.getElementById("opened-modal-title").textContent = cap.name;
  document.getElementById("opened-modal-meta").textContent =
    `From ${cap.owner} to ${cap.recipient} • Open date: ${cap.openDate}`;

  document.getElementById("opened-letter-text").textContent =
    contents.letter || "(No letter included.)";

  const itemsGrid = document.getElementById("opened-items-grid");
  itemsGrid.innerHTML = "";
  document.getElementById(
    "opened-items-heading"
  ).textContent = `Items (${contents.items.length})`;

  if (contents.items.length === 0) {
    const emptyMsg = document.createElement("p");
    emptyMsg.className = "muted";
    emptyMsg.textContent = "This capsule contained no additional items.";
    itemsGrid.appendChild(emptyMsg);
  } else {
    for (const item of contents.items) {
      // Polymorphism: reveal() works uniformly for TextItem, PhotoItem, and VideoItem.
      const info = item.reveal();
      const card = document.createElement("div");
      card.className = "revealed-item";

      const head = document.createElement("div");
      head.className = "revealed-item-head";

      const left = document.createElement("div");
      const tag = document.createElement("span");
      tag.className = "item-tag";
      tag.textContent = info.type;
      const title = document.createElement("strong");
      title.style.marginLeft = "8px";
      title.textContent = info.heading;
      left.appendChild(tag);
      left.appendChild(title);

      const time = document.createElement("span");
      time.className = "muted small";
      time.textContent = new Date(info.createdAt).toLocaleString();

      head.appendChild(left);
      head.appendChild(time);
      card.appendChild(head);

      if (info.type === "text") {
        const body = document.createElement("p");
        body.className = "revealed-text-body";
        body.textContent = info.body;
        card.appendChild(body);
      } else {
        const wrap = document.createElement("div");
        wrap.className = "media-thumb-wrap";

        if (info.blob) {
          const url = trackObjectUrl(info.blob);
          if (info.type === "photo") {
            const img = document.createElement("img");
            img.src = url;
            img.alt = info.heading;
            img.className = "media-thumb";
            wrap.appendChild(img);
          } else {
            const vid = document.createElement("video");
            vid.src = url;
            vid.className = "media-thumb";
            vid.muted = true;
            wrap.appendChild(vid);
          }

          const metaBox = document.createElement("div");
          const captionP = document.createElement("p");
          captionP.className = "muted small";
          captionP.textContent = `${info.caption || "No caption"} • ${formatBytes(
            info.size
          )}`;
          const viewBtn = document.createElement("button");
          viewBtn.type = "button";
          viewBtn.className = "btn btn-secondary btn-sm";
          viewBtn.style.marginTop = "8px";
          viewBtn.textContent =
            info.type === "photo" ? "Open Photo Viewer" : "Play Video";
          viewBtn.addEventListener("click", () => openMediaViewer(info, url));
          metaBox.appendChild(captionP);
          metaBox.appendChild(viewBtn);
          wrap.appendChild(metaBox);
        } else {
          const refMsg = document.createElement("p");
          refMsg.className = "muted small";
          refMsg.textContent = `External media reference (${
            info.externalRef || info.heading
          }). Embedded binary was not present in the imported JSON.`;
          wrap.appendChild(refMsg);
        }

        card.appendChild(wrap);
      }

      itemsGrid.appendChild(card);
    }
  }

  const eventsList = document.getElementById("opened-events-list");
  eventsList.innerHTML = "";
  for (const ev of events) {
    const li = document.createElement("li");
    li.textContent = `[${ev.eventType}] ${new Date(
      ev.eventAt
    ).toLocaleString()} — ${ev.details}`;
    eventsList.appendChild(li);
  }

  openModal("opened-modal");
}

function openMediaViewer(info, objectUrl) {
  document.getElementById("media-modal-title").textContent = info.heading;
  document.getElementById("media-modal-caption").textContent =
    info.caption || `${info.type.toUpperCase()} • ${formatBytes(info.size)}`;

  const stage = document.getElementById("media-modal-stage");
  stage.innerHTML = "";

  if (info.type === "photo") {
    const img = document.createElement("img");
    img.src = objectUrl;
    img.alt = info.heading;
    stage.appendChild(img);
  } else {
    const video = document.createElement("video");
    video.src = objectUrl;
    video.controls = true;
    video.autoplay = true;
    stage.appendChild(video);
  }

  const dl = document.getElementById("media-download-link");
  dl.href = objectUrl;
  dl.download = info.heading;
  openModal("media-modal");
}

async function handleExportCapsule(capsuleId) {
  let cap = null;
  if (cloudClient.isAuthenticated) {
    const summary = state.capsules.find((c) => c.id === capsuleId);
    if (!summary) {
      showToast("Capsule not found.", "error");
      return;
    }
    if (summary.isLocked) {
      showToast(
        `Cloud capsule is locked until ${summary.openDate} and cannot be exported early.`,
        "error"
      );
      return;
    }
    const opened = await cloudClient.openCapsule(summary);
    cap = new TimeCapsule({
      id: summary.id,
      name: summary.name,
      owner: summary.owner,
      recipient: summary.recipient,
      openDate: summary.openDate,
      letter: opened.contents.letter,
      allowNonFutureDate: true,
      createdAt: summary.createdAt,
      sealedAt: summary.sealedAt,
    });
    for (const item of opened.contents.items) {
      cap.addItem(item);
    }
    cap.seal();
  } else {
    cap = await vaultDb.getCapsule(capsuleId);
  }

  if (!cap) {
    showToast("Capsule not found.", "error");
    return;
  }
  try {
    const bundle = await cap.toPortableBundle();
    const jsonBlob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(jsonBlob);
    const a = document.createElement("a");
    const safeName = cap.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
    a.href = url;
    a.download = `${safeName || "time_capsule"}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Exported '${cap.name}' as JSON.`, "success");
  } catch (err) {
    showToast(err.message || "Failed to export capsule.", "error");
  }
}

async function handleDeleteCapsule(capsuleId) {
  const cap = state.capsules.find((c) => c.id === capsuleId);
  const label = cap ? cap.name : "this capsule";
  const target = cloudClient.isAuthenticated ? "Supabase Cloud" : "your browser vault";
  if (!window.confirm(`Delete '${label}' from ${target}?`)) {
    return;
  }
  if (cloudClient.isAuthenticated) {
    await cloudClient.deleteCapsule(capsuleId);
  } else {
    await vaultDb.deleteCapsule(capsuleId);
  }
  await refreshVault();
  showToast(`Deleted '${label}'.`, "info");
}

async function handleImportFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const capsule = TimeCapsule.fromPortableJSON(parsed);
    if (cloudClient.isAuthenticated) {
      await cloudClient.saveCapsule(capsule, "Imported from JSON bundle.");
    } else {
      await vaultDb.saveCapsule(capsule, "Imported from JSON bundle.");
    }
    await refreshVault();
    showToast(`Imported '${capsule.name}' into your vault.`, "success");
  } catch (err) {
    showToast(`Import failed: ${err.message}`, "error");
  }
}

async function createSamplePhotoBlob() {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const grad = ctx.createLinearGradient(0, 0, 640, 360);
  grad.addColorStop(0, "#0f172a");
  grad.addColorStop(1, "#1e3a5f");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 640, 360);

  ctx.fillStyle = "#fde68a";
  ctx.beginPath();
  ctx.arc(520, 85, 34, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 30px sans-serif";
  ctx.fillText("ChronoVault Sample Postcard", 42, 165);
  ctx.fillStyle = "#94a3b8";
  ctx.font = "18px sans-serif";
  ctx.fillText("Sealed on 2019-12-31 • Opened from the Past", 42, 202);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        resolve(null);
        return;
      }
      resolve(new File([blob], "sample_postcard.png", { type: "image/png" }));
    }, "image/png");
  });
}

async function loadSampleCapsule() {
  try {
    const capsule = new TimeCapsule({
      name: "2020 Time Capsule (Sample)",
      owner: "Past You",
      recipient: "Future You",
      openDate: "2020-01-01",
      letter:
        "Hello from the past!\n\nThis sample capsule has an open date in 2020 so you can immediately see how an unlocked capsule reveals its letter, text messages, and media.",
      allowNonFutureDate: true,
    });
    capsule.addItem(
      new TextItem(
        "Remember to celebrate small wins and keep building cool things.",
        "Reminder"
      )
    );
    const photoFile = await createSamplePhotoBlob();
    if (photoFile) {
      capsule.addItem(new PhotoItem(photoFile, "Generated sample postcard"));
    }
    capsule.seal();
    if (cloudClient.isAuthenticated) {
      await cloudClient.saveCapsule(capsule, "Loaded sample capsule.");
    } else {
      await vaultDb.saveCapsule(capsule, "Loaded sample capsule.");
    }
    await refreshVault();
    showToast("Sample capsule added! Click 'Open Capsule' to view it.", "success");
  } catch (err) {
    showToast(`Could not load sample: ${err.message}`, "error");
  }
}

function setupDropzone(dropzoneId, inputId, selectedLabelId, acceptFn, onFile) {
  const dropzone = document.getElementById(dropzoneId);
  const input = document.getElementById(inputId);
  const selectedLabel = document.getElementById(selectedLabelId);

  const chooseFile = (file) => {
    if (!file) return;
    try {
      acceptFn(file);
      onFile(file);
      selectedLabel.textContent = `Selected: ${file.name} (${formatBytes(file.size)})`;
      selectedLabel.classList.remove("hidden");
    } catch (err) {
      onFile(null);
      selectedLabel.classList.add("hidden");
      showToast(err.message, "error");
    }
  };

  dropzone.addEventListener("click", () => input.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => chooseFile(input.files[0]));

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragleave", () => {
    dropzone.classList.remove("is-dragover");
  });
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("is-dragover");
    chooseFile(e.dataTransfer.files[0]);
  });
}

function setMinOpenDate() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const y = tomorrow.getFullYear();
  const m = String(tomorrow.getMonth() + 1).padStart(2, "0");
  const d = String(tomorrow.getDate()).padStart(2, "0");
  const minISO = `${y}-${m}-${d}`;
  const dateInput = document.getElementById("cap-open-date");
  dateInput.min = minISO;
  if (!dateInput.value) {
    dateInput.value = minISO;
  }
}

function resetCreateForm() {
  document.getElementById("capsule-meta-form").reset();
  setMinOpenDate();
  document.getElementById("text-title").value = "";
  document.getElementById("text-body").value = "";
  document.getElementById("photo-caption").value = "";
  document.getElementById("video-caption").value = "";
  document.getElementById("photo-file-input").value = "";
  document.getElementById("video-file-input").value = "";
  document.getElementById("photo-selected-name").classList.add("hidden");
  document.getElementById("video-selected-name").classList.add("hidden");
  state.pendingPhotoFile = null;
  state.pendingVideoFile = null;
  state.draftItems = [];
  renderDraftItems();
}

function bindEvents() {
  // Navigation
  document.querySelectorAll(".nav-tab[data-view-target]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.viewTarget));
  });
  document
    .getElementById("goto-create-btn")
    .addEventListener("click", () => switchView("create"));
  document
    .getElementById("empty-create-btn")
    .addEventListener("click", () => switchView("create"));
  document
    .getElementById("back-to-vault-btn")
    .addEventListener("click", () => switchView("vault"));

  // Sample & Import
  document
    .getElementById("load-sample-btn")
    .addEventListener("click", loadSampleCapsule);
  document
    .getElementById("empty-sample-btn")
    .addEventListener("click", loadSampleCapsule);
  document
    .getElementById("import-capsule-input")
    .addEventListener("change", (e) => {
      handleImportFile(e.target.files[0]);
      e.target.value = "";
    });

  // Search & Filters
  document.getElementById("vault-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderVault();
  });
  document.querySelectorAll(".pill[data-filter]").forEach((pill) => {
    pill.addEventListener("click", () => {
      state.filter = pill.dataset.filter;
      document.querySelectorAll(".pill[data-filter]").forEach((p) => {
        p.classList.toggle("is-active", p === pill);
      });
      renderVault();
    });
  });

  // Item Type Tabs
  document.querySelectorAll(".type-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.itemTab;
      document.querySelectorAll(".type-tab").forEach((t) => {
        const active = t === tab;
        t.classList.toggle("is-active", active);
        t.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".item-panel").forEach((panel) => {
        panel.classList.toggle("is-active", panel.id === `panel-add-${target}`);
      });
    });
  });

  // Add Text
  document.getElementById("add-text-btn").addEventListener("click", () => {
    const title = document.getElementById("text-title").value;
    const body = document.getElementById("text-body").value;
    try {
      const item = new TextItem(body, title);
      state.draftItems.push(item);
      document.getElementById("text-title").value = "";
      document.getElementById("text-body").value = "";
      renderDraftItems();
      showToast("Text message added to draft.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Dropzones
  setupDropzone(
    "photo-dropzone",
    "photo-file-input",
    "photo-selected-name",
    (file) => new PhotoItem(file),
    (file) => {
      state.pendingPhotoFile = file;
    }
  );
  setupDropzone(
    "video-dropzone",
    "video-file-input",
    "video-selected-name",
    (file) => new VideoItem(file),
    (file) => {
      state.pendingVideoFile = file;
    }
  );

  // Add Photo
  document.getElementById("add-photo-btn").addEventListener("click", () => {
    if (!state.pendingPhotoFile) {
      showToast("Please select a photo file first.", "error");
      return;
    }
    try {
      const caption = document.getElementById("photo-caption").value;
      const item = new PhotoItem(state.pendingPhotoFile, caption);
      state.draftItems.push(item);
      state.pendingPhotoFile = null;
      document.getElementById("photo-file-input").value = "";
      document.getElementById("photo-caption").value = "";
      document.getElementById("photo-selected-name").classList.add("hidden");
      renderDraftItems();
      showToast("Photo added to draft.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Add Video
  document.getElementById("add-video-btn").addEventListener("click", () => {
    if (!state.pendingVideoFile) {
      showToast("Please select a video file first.", "error");
      return;
    }
    try {
      const caption = document.getElementById("video-caption").value;
      const item = new VideoItem(state.pendingVideoFile, caption);
      state.draftItems.push(item);
      state.pendingVideoFile = null;
      document.getElementById("video-file-input").value = "";
      document.getElementById("video-caption").value = "";
      document.getElementById("video-selected-name").classList.add("hidden");
      renderDraftItems();
      showToast("Video added to draft.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Seal Capsule
  document
    .getElementById("seal-capsule-btn")
    .addEventListener("click", async () => {
      const name = document.getElementById("cap-name").value;
      const owner = document.getElementById("cap-owner").value;
      const recipient = document.getElementById("cap-recipient").value;
      const openDate = document.getElementById("cap-open-date").value;
      const letter = document.getElementById("cap-letter").value;

      try {
        const capsule = new TimeCapsule({
          name,
          owner,
          recipient,
          openDate,
          letter,
        });
        for (const item of state.draftItems) {
          capsule.addItem(item);
        }
        capsule.seal();
        if (cloudClient.isAuthenticated) {
          await cloudClient.saveCapsule(
            capsule,
            "Created and sealed in browser."
          );
        } else {
          await vaultDb.saveCapsule(
            capsule,
            "Created and sealed in browser."
          );
        }
        resetCreateForm();
        await refreshVault();
        switchView("vault");
        showToast(
          `Capsule '${capsule.name}' sealed until ${capsule.openDate}!`,
          "success"
        );
      } catch (err) {
        showToast(err.message || "Could not seal capsule.", "error");
      }
    });

  // Cloud Auth Modal & Handlers
  document.getElementById("cloud-auth-btn").addEventListener("click", () => {
    updateCloudUI();
    openModal("cloud-modal");
  });

  document
    .getElementById("cloud-signin-btn")
    .addEventListener("click", async () => {
      const email = document.getElementById("cloud-email").value;
      const password = document.getElementById("cloud-password").value;
      if (!email.trim() || !password) {
        showToast("Please enter email and password.", "error");
        return;
      }
      try {
        await cloudClient.signIn(email, password);
        document.getElementById("cloud-password").value = "";
        updateCloudUI();
        closeModal("cloud-modal");
        await refreshVault();
        showToast(`Signed in as ${cloudClient.userEmail}`, "success");
      } catch (err) {
        showToast(`Sign in failed: ${err.message}`, "error");
      }
    });

  document
    .getElementById("cloud-signup-btn")
    .addEventListener("click", async () => {
      const email = document.getElementById("cloud-email").value;
      const password = document.getElementById("cloud-password").value;
      if (!email.trim() || password.length < 6) {
        showToast("Enter a valid email and at least 6 characters.", "error");
        return;
      }
      try {
        const res = await cloudClient.signUp(email, password);
        document.getElementById("cloud-password").value = "";
        updateCloudUI();
        if (res.confirmed) {
          closeModal("cloud-modal");
          await refreshVault();
          showToast(`Account created and signed in as ${email}!`, "success");
        } else {
          showToast(
            "Check your email to confirm your Supabase account, then sign in.",
            "info"
          );
        }
      } catch (err) {
        showToast(`Sign up failed: ${err.message}`, "error");
      }
    });

  document
    .getElementById("cloud-signout-btn")
    .addEventListener("click", async () => {
      cloudClient.signOut();
      updateCloudUI();
      closeModal("cloud-modal");
      await refreshVault();
      showToast("Signed out. Switched back to Local Browser Vault.", "info");
    });

  // Modal Close & Export Handlers
  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => closeModal(el.dataset.closeModal));
  });
  document
    .getElementById("locked-export-btn")
    .addEventListener("click", () =>
      handleExportCapsule(state.activeModalCapsuleId)
    );
  document
    .getElementById("opened-export-btn")
    .addEventListener("click", () =>
      handleExportCapsule(state.activeModalCapsuleId)
    );
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      ["media-modal", "opened-modal", "locked-modal", "cloud-modal"].forEach(
        (id) => {
          if (!document.getElementById(id).classList.contains("hidden")) {
            closeModal(id);
          }
        }
      );
    }
  });
}

async function loadCloudConfig() {
  if (window.location.protocol !== "http:" && window.location.protocol !== "https:") {
    return;
  }
  try {
    const resp = await fetch("./api/config");
    if (!resp.ok) return;
    const cfg = await resp.json();
    if (cfg && cfg.supabaseUrl && cfg.supabasePublishableKey) {
      cloudClient.configure(cfg.supabaseUrl, cfg.supabasePublishableKey);
    }
  } catch {
    // Static hosts (e.g., GitHub Pages) have no /api/config; stay in Local Mode.
  }
}

async function bootstrap() {
  setMinOpenDate();
  bindEvents();
  renderDraftItems();

  await loadCloudConfig();
  updateCloudUI();

  try {
    await vaultDb.init();
    await refreshVault();
  } catch (err) {
    showToast(err.message || "Could not initialize browser storage.", "error");
  }

  state.countdownTimerId = window.setInterval(updateLiveCountdowns, 1000);
}

document.addEventListener("DOMContentLoaded", bootstrap);
