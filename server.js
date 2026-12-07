const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const zlib = require("zlib");
const os = require("os");
const { GoogleGenAI, Type } = require("@google/genai");

if (typeof process.loadEnvFile === "function" && fs.existsSync(path.join(__dirname, ".env"))) {
  try {
    process.loadEnvFile(path.join(__dirname, ".env"));
  } catch {}
}

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const MAX_FILE = 50 * 1024 * 1024;
const TOTAL_QUOTA = 10 * 1024 * 1024 * 1024;

function resolveStorageDir() {
  const candidates = [
    path.join(__dirname, ".cloud-storage"),
    path.join(os.tmpdir(), "sera-business-hub-storage")
  ];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
      const probe = path.join(dir, `.write-test-${process.pid}`);
      fs.writeFileSync(probe, "ok");
      fs.unlinkSync(probe);
      return dir;
    } catch {}
  }
  return candidates[1];
}

const STORAGE_DIR = resolveStorageDir();
const BLOBS_DIR = path.join(STORAGE_DIR, "blobs");
const META_PATH = path.join(STORAGE_DIR, "metadata.json");
const ADMIN_STORE_PATH = path.join(STORAGE_DIR, "admin-store.json");
const SUBSCRIPTION_STORE_PATH = path.join(STORAGE_DIR, "subscription-store.json");
const WORKSPACE_USERS_PATH = path.join(STORAGE_DIR, "workspace-users.json");
const WORKSPACE_SESSIONS_PATH = path.join(STORAGE_DIR, "workspace-sessions.json");
const WORKSPACE_DB_PATH = path.join(STORAGE_DIR, "workspace-db.json");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const WORKSPACE_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const WORKSPACE_COLLECTIONS = new Set([
  "products",
  "sales",
  "computerServices",
  "schoolStudents",
  "schoolFormQuestions",
  "schoolDocuments",
  "printOrders",
  "bkashTransactions",
  "nagadTransactions",
  "dueLedger",
  "businessSettings",
  "onlineProducts"
]);
const adminSessions = new Map();
const adminRateLimits = new Map();
const authRateLimits = new Map();
const workspaceUsers = new Map();
const workspaceSessions = new Map();
const workspaceDb = Object.create(null);

fs.mkdirSync(BLOBS_DIR, { recursive: true });

// Persistent local store for Cloud Storage (/api/cloud/*)
const cloudFolders = new Map();
const cloudFiles = new Map();
const cloudShares = new Map();

function loadMetadata() {
  if (!fs.existsSync(META_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(META_PATH, "utf8"));
    for (const folder of raw.folders || []) {
      if (folder && folder.id) cloudFolders.set(folder.id, folder);
    }
    for (const file of raw.files || []) {
      if (file && file.id) cloudFiles.set(file.id, file);
    }
    for (const share of raw.shares || []) {
      if (share && share.token) cloudShares.set(share.token, share);
    }
  } catch (err) {
    console.warn("Could not load cloud metadata:", err.message);
  }
}

function saveMetadata() {
  const payload = {
    folders: [...cloudFolders.values()],
    files: [...cloudFiles.values()],
    shares: [...cloudShares.values()]
  };
  const tmp = META_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, META_PATH);
}

loadMetadata();

const DEFAULT_ADMIN_SETTINGS = {
  noticeEnabled: false,
  noticeText: "",
  noticeTone: "info",
  maintenanceEnabled: false,
  maintenanceMessage: "",
  enableCloudUploads: true,
  enableAiAgents: true,
  enableOnlineCatalog: true,
  supportPhone: "",
  supportEmail: "",
  subscriptionEnabled: true,
  subscriptionTrialDays: 7,
  subscriptionWeeklyPrice: 200,
  subscriptionBkashNumber: "",
  subscriptionBkashType: "Personal",
  subscriptionNagadNumber: "",
  subscriptionNagadType: "Personal"
};

let adminStore = {
  passcodeHash: "",
  passcodeSalt: "",
  settings: { ...DEFAULT_ADMIN_SETTINGS },
  auditLogs: []
};

function loadAdminStore() {
  if (!fs.existsSync(ADMIN_STORE_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(ADMIN_STORE_PATH, "utf8"));
    adminStore = {
      passcodeHash: typeof raw.passcodeHash === "string" ? raw.passcodeHash : "",
      passcodeSalt: typeof raw.passcodeSalt === "string" ? raw.passcodeSalt : "",
      settings: {
        ...DEFAULT_ADMIN_SETTINGS,
        ...(raw.settings && typeof raw.settings === "object" ? raw.settings : {})
      },
      auditLogs: Array.isArray(raw.auditLogs) ? raw.auditLogs.slice(0, 100) : []
    };
  } catch (err) {
    console.warn("Could not load admin store:", err.message);
  }
}

function saveAdminStore() {
  const tmp = ADMIN_STORE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(adminStore, null, 2));
  fs.renameSync(tmp, ADMIN_STORE_PATH);
}

function recordAdminAudit(action, actor, details = "") {
  adminStore.auditLogs.unshift({
    id: crypto.randomUUID(),
    action: String(action || "").slice(0, 80),
    actor: String(actor || "admin").slice(0, 120),
    details: String(details || "").slice(0, 240),
    createdAt: Date.now()
  });
  if (adminStore.auditLogs.length > 100) {
    adminStore.auditLogs = adminStore.auditLogs.slice(0, 100);
  }
  saveAdminStore();
}

loadAdminStore();

function atomicWriteJson(filePath, data) {
  const tmp = filePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function loadWorkspaceStores() {
  if (fs.existsSync(WORKSPACE_USERS_PATH)) {
    try {
      const users = JSON.parse(fs.readFileSync(WORKSPACE_USERS_PATH, "utf8"));
      for (const u of Array.isArray(users) ? users : []) {
        if (u && u.id && u.identifier && u.passwordHash && u.salt) {
          workspaceUsers.set(String(u.identifier).toLowerCase(), u);
        }
      }
    } catch (err) {
      console.warn("Could not load workspace users:", err.message);
    }
  }
  if (fs.existsSync(WORKSPACE_SESSIONS_PATH)) {
    try {
      const now = Date.now();
      const sessions = JSON.parse(fs.readFileSync(WORKSPACE_SESSIONS_PATH, "utf8"));
      for (const s of Array.isArray(sessions) ? sessions : []) {
        if (s && s.tokenHash && s.expiresAt > now) {
          workspaceSessions.set(s.tokenHash, s);
        }
      }
    } catch (err) {
      console.warn("Could not load workspace sessions:", err.message);
    }
  }
  for (const coll of WORKSPACE_COLLECTIONS) {
    workspaceDb[coll] = [];
  }
  if (fs.existsSync(WORKSPACE_DB_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(WORKSPACE_DB_PATH, "utf8"));
      for (const coll of WORKSPACE_COLLECTIONS) {
        workspaceDb[coll] = Array.isArray(raw?.[coll]) ? raw[coll] : [];
      }
    } catch (err) {
      console.warn("Could not load workspace db:", err.message);
    }
  }
}

function saveWorkspaceUsers() {
  atomicWriteJson(WORKSPACE_USERS_PATH, [...workspaceUsers.values()]);
}

function saveWorkspaceSessions() {
  const now = Date.now();
  const valid = [...workspaceSessions.values()].filter((s) => s.expiresAt > now);
  atomicWriteJson(WORKSPACE_SESSIONS_PATH, valid);
}

function saveWorkspaceDb() {
  const out = {};
  for (const coll of WORKSPACE_COLLECTIONS) {
    out[coll] = workspaceDb[coll] || [];
  }
  atomicWriteJson(WORKSPACE_DB_PATH, out);
}

loadWorkspaceStores();

const DAY_MS = 24 * 60 * 60 * 1000;
let subscriptionStore = {
  accounts: Object.create(null),
  payments: [],
  usedTrxIds: []
};

function loadSubscriptionStore() {
  if (!fs.existsSync(SUBSCRIPTION_STORE_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(SUBSCRIPTION_STORE_PATH, "utf8"));
    subscriptionStore = {
      accounts: raw && raw.accounts && typeof raw.accounts === "object" ? { ...raw.accounts } : Object.create(null),
      payments: Array.isArray(raw?.payments) ? raw.payments : [],
      usedTrxIds: Array.isArray(raw?.usedTrxIds) ? raw.usedTrxIds.map((x) => String(x).toUpperCase()) : []
    };
  } catch (err) {
    console.warn("Could not load subscription store:", err.message);
  }
}

function saveSubscriptionStore() {
  atomicWriteJson(SUBSCRIPTION_STORE_PATH, subscriptionStore);
}

loadSubscriptionStore();

function getSubscriptionPlanConfig() {
  const trialDays = Math.max(1, Math.min(30, Number(adminStore.settings.subscriptionTrialDays) || 7));
  const weeklyPrice = Math.max(1, Math.min(50000, Number(adminStore.settings.subscriptionWeeklyPrice) || 200));
  return {
    enabled: adminStore.settings.subscriptionEnabled !== false,
    trialDays,
    weeklyPrice,
    bkashNumber: String(adminStore.settings.subscriptionBkashNumber || "").trim(),
    bkashType: ["Personal", "Merchant", "Agent"].includes(adminStore.settings.subscriptionBkashType)
      ? adminStore.settings.subscriptionBkashType
      : "Personal",
    nagadNumber: String(adminStore.settings.subscriptionNagadNumber || "").trim(),
    nagadType: ["Personal", "Merchant", "Agent"].includes(adminStore.settings.subscriptionNagadType)
      ? adminStore.settings.subscriptionNagadType
      : "Personal"
  };
}

function getOrCreateUserSubscription(user, adminSessionActive = false) {
  const plan = getSubscriptionPlanConfig();
  const now = Date.now();
  if (adminSessionActive || (user && isAdmin(user))) {
    return {
      state: "admin",
      active: true,
      locked: false,
      isAdmin: true,
      trialStartedAt: 0,
      trialEndsAt: 0,
      paidUntil: 0,
      activeUntil: 0,
      daysLeft: 9999,
      hoursLeft: 9999,
      plan,
      payments: []
    };
  }
  if (!user || !user.uid || user.uid === "local-workspace") {
    return {
      state: "guest",
      active: true,
      locked: false,
      isAdmin: false,
      trialStartedAt: 0,
      trialEndsAt: 0,
      paidUntil: 0,
      activeUntil: 0,
      daysLeft: plan.trialDays,
      hoursLeft: plan.trialDays * 24,
      plan,
      payments: []
    };
  }

  let acct = subscriptionStore.accounts[user.uid];
  let dirty = false;
  if (!acct) {
    acct = {
      uid: user.uid,
      email: String(user.email || ""),
      name: String(user.name || ""),
      trialStartedAt: now,
      trialEndsAt: now + plan.trialDays * DAY_MS,
      paidUntil: 0,
      lastPaymentAt: 0,
      updatedAt: now
    };
    subscriptionStore.accounts[user.uid] = acct;
    dirty = true;
  } else {
    if (user.email && acct.email !== user.email) {
      acct.email = String(user.email);
      dirty = true;
    }
    if (user.name && acct.name !== user.name) {
      acct.name = String(user.name);
      dirty = true;
    }
  }
  if (dirty) saveSubscriptionStore();

  const trialEndsAt = Number(acct.trialEndsAt) || 0;
  const paidUntil = Number(acct.paidUntil) || 0;
  const activeUntil = Math.max(trialEndsAt, paidUntil);
  const inPaid = paidUntil > now;
  const inTrial = !inPaid && trialEndsAt > now;
  const active = !plan.enabled || activeUntil > now;
  const locked = !active;
  const remainingMs = Math.max(0, activeUntil - now);
  const daysLeft = Math.ceil(remainingMs / DAY_MS);
  const hoursLeft = Math.ceil(remainingMs / (60 * 60 * 1000));
  const payments = subscriptionStore.payments
    .filter((p) => p.uid === user.uid)
    .slice(0, 15);

  return {
    state: !plan.enabled ? "free" : inPaid ? "paid" : inTrial ? "trial" : "expired",
    active,
    locked,
    isAdmin: false,
    trialStartedAt: Number(acct.trialStartedAt) || now,
    trialEndsAt,
    paidUntil,
    activeUntil,
    daysLeft,
    hoursLeft,
    plan,
    payments
  };
}

async function checkUserSubscriptionGate(req) {
  const adminActor = await resolveAdminActor(req);
  if (adminActor) return { ok: true, sub: getOrCreateUserSubscription(null, true) };
  const user = await userFromRequest(req);
  if (!user || user.uid === "local-workspace") {
    return { ok: true, user, sub: getOrCreateUserSubscription(user, false) };
  }
  const sub = getOrCreateUserSubscription(user, false);
  return { ok: !sub.locked, user, sub };
}

function getFirebaseConfig() {
  const appletConfigPath = path.join(__dirname, "firebase-applet-config.json");
  if (fs.existsSync(appletConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(appletConfigPath, "utf8"));
      if (parsed && parsed.apiKey) return parsed;
    } catch (err) {
      console.warn("Could not read firebase-applet-config.json:", err.message);
    }
  }
  return {
    apiKey: process.env.FIREBASE_API_KEY || "AIzaSyCVj0rHsze4z6hFK6w-xdocbRbytUbKQP8",
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || "gen-lang-client-0050429980.firebaseapp.com",
    projectId: process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0050429980",
    firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID || "ai-studio-business-d3116d84-5b83-4553-9b41-ce75173d8ffe",
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET || "gen-lang-client-0050429980.firebasestorage.app",
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || "430392829983",
    appId: process.env.FIREBASE_APP_ID || "1:430392829983:web:55c08652b088f4f0d18d2a",
    measurementId: process.env.FIREBASE_MEASUREMENT_ID || ""
  };
}

function cleanName(name) {
  return String(name || "file").replace(/[\\/\0-\x1f\x7f]/g, "_").slice(0, 180);
}

function getConfiguredAdminEmail() {
  return String(process.env.ADMIN_EMAIL || "hmd582600@gmail.com").trim().toLowerCase();
}

function isAdmin(user) {
  const adminEmail = getConfiguredAdminEmail();
  return Boolean(
    user &&
      user.verified &&
      user.emailVerified !== false &&
      user.email &&
      adminEmail &&
      user.email === adminEmail
  );
}

function hashPasscode(passcode, saltHex) {
  return crypto.scryptSync(String(passcode), saltHex, 64).toString("hex");
}

function verifyPasscodeMatch(passcode) {
  const envPass = String(process.env.ADMIN_PASSCODE || "");
  if (envPass) {
    const a = crypto.createHash("sha256").update(String(passcode || "")).digest();
    const b = crypto.createHash("sha256").update(envPass).digest();
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!adminStore.passcodeHash || !adminStore.passcodeSalt) return false;
  const candidate = Buffer.from(hashPasscode(passcode, adminStore.passcodeSalt), "hex");
  const expected = Buffer.from(adminStore.passcodeHash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function isPasscodeConfigured() {
  return Boolean(String(process.env.ADMIN_PASSCODE || "") || (adminStore.passcodeHash && adminStore.passcodeSalt));
}

function checkAdminRateLimit(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entry = adminRateLimits.get(ip);
  if (!entry || now - entry.windowStart > windowMs) {
    adminRateLimits.set(ip, { windowStart: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= 15;
}

function clearAdminRateLimit(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
  adminRateLimits.delete(ip);
}

function getAdminSessionFromToken(token) {
  if (!token) return null;
  const session = adminSessions.get(token);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    adminSessions.delete(token);
    return null;
  }
  return session;
}

async function resolveAdminActor(req) {
  const adminHeader = String(req.headers["x-admin-token"] || "").trim();
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  const session = getAdminSessionFromToken(adminHeader) || getAdminSessionFromToken(bearer);
  if (session) {
    return { ok: true, mode: "passcode", actor: session.actor, token: adminHeader || bearer };
  }

  if (bearer) {
    const fbUser = await userFromRequest({ headers: { authorization: "Bearer " + bearer } });
    if (isAdmin(fbUser)) {
      return { ok: true, mode: "firebase", actor: fbUser.email || fbUser.uid, token: "" };
    }
  }
  return null;
}

function checkAuthRateLimit(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entry = authRateLimits.get(ip);
  if (!entry || now - entry.windowStart > windowMs) {
    authRateLimits.set(ip, { windowStart: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= 25;
}

function clearAuthRateLimit(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
  authRateLimits.delete(ip);
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isHttpsRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return Boolean(req.secure || proto.includes("https"));
}

function setWorkspaceSessionCookie(req, res, token) {
  const maxAge = Math.floor(WORKSPACE_SESSION_TTL_MS / 1000);
  const attrs = [
    `sera_ws_session=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly"
  ];
  if (isHttpsRequest(req)) {
    attrs.push("Secure", "SameSite=None", "Partitioned");
  } else {
    attrs.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", attrs.join("; "));
}

function clearWorkspaceSessionCookie(req, res) {
  const attrs = ["sera_ws_session=", "Path=/", "Max-Age=0", "HttpOnly"];
  if (isHttpsRequest(req)) {
    attrs.push("Secure", "SameSite=None", "Partitioned");
  } else {
    attrs.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", attrs.join("; "));
}

function hashTokenSha256(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function resolveWorkspaceSession(token) {
  if (!token || !/^[a-f0-9]{64}$/i.test(token)) return null;
  const tokenHash = hashTokenSha256(token);
  const session = workspaceSessions.get(tokenHash);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    workspaceSessions.delete(tokenHash);
    saveWorkspaceSessions();
    return null;
  }
  return {
    uid: "ws_" + session.userId,
    email: session.email || "",
    emailVerified: false,
    name: session.name || session.identifier || "Workspace User",
    identifier: session.identifier || "",
    verified: false,
    workspaceAuth: true,
    tokenHash
  };
}

function verifyCookieOrigin(req) {
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7).trim()) return true;
  if (req.headers["x-requested-with"]) return true;
  const origin = String(req.headers.origin || "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

async function userFromRequest(req) {
  const apiKey = getFirebaseConfig().apiKey;
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (bearer && /^[a-f0-9]{64}$/i.test(bearer)) {
    return resolveWorkspaceSession(bearer);
  }

  if (bearer && apiKey) {
    try {
      const response = await fetch(
        "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
          encodeURIComponent(apiKey),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ idToken: bearer })
        }
      );
      if (response.ok) {
        const data = await response.json();
        const user = data.users && data.users[0];
        if (user && user.localId) {
          return {
            uid: user.localId,
            email: String(user.email || "").toLowerCase(),
            emailVerified: user.emailVerified !== false,
            name: user.displayName || "",
            verified: true,
            workspaceAuth: false
          };
        }
      }
    } catch {}
  }

  const cookieToken = parseCookies(req).sera_ws_session || "";
  const cookieUser = resolveWorkspaceSession(cookieToken);
  if (cookieUser) return cookieUser;

  if (!apiKey && !bearer) {
    return {
      uid: "local-workspace",
      email: "",
      name: "Local Workspace",
      verified: false,
      workspaceAuth: false
    };
  }

  return null;
}

function getTotalUsedBytes() {
  let total = 0;
  for (const file of cloudFiles.values()) {
    total += file.size || 0;
  }
  return total;
}

function blobPathForId(id) {
  if (!UUID_RE.test(id)) return null;
  return path.join(BLOBS_DIR, id);
}

function deleteFileRecord(file) {
  const blobPath = blobPathForId(file.id);
  if (blobPath && fs.existsSync(blobPath)) {
    fs.unlinkSync(blobPath);
  }
  cloudFiles.delete(file.id);
  for (const [token, share] of cloudShares.entries()) {
    if (share.file_id === file.id) cloudShares.delete(token);
  }
}

app.get("/api/firebase-config", (_req, res) => {
  res.setHeader("cache-control", "no-store");
  res.json(getFirebaseConfig());
});

function normalizeBarcodeParam(raw) {
  const bnDigits = "০১২৩৪৫৬৭৮৯";
  return String(raw || "")
    .replace(/[০-৯]/g, (d) => String(bnDigits.indexOf(d)))
    .replace(/[\s-]+/g, "")
    .trim();
}

async function fetchJsonWithTimeout(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "SeraBusinessHub/1.0" }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

app.get("/api/barcode/:code", async (req, res) => {
  const code = normalizeBarcodeParam(req.params.code);
  if (!/^[A-Za-z0-9]{3,64}$/.test(code)) {
    return res.status(400).json({ error: "Invalid barcode format." });
  }

  const encoded = encodeURIComponent(code);
  const [off, obf, opf, upc] = await Promise.all([
    fetchJsonWithTimeout(`https://world.openfoodfacts.org/api/v2/product/${encoded}.json`),
    fetchJsonWithTimeout(`https://world.openbeautyfacts.org/api/v2/product/${encoded}.json`),
    fetchJsonWithTimeout(`https://world.openproductsfacts.org/api/v2/product/${encoded}.json`),
    fetchJsonWithTimeout(`https://api.upcitemdb.com/prod/trial/lookup?upc=${encoded}`)
  ]);

  const upcItem = upc && upc.code === "OK" && Array.isArray(upc.items) ? upc.items[0] : null;
  const openFactEntry = [
    { data: off, source: "Open Food Facts" },
    { data: obf, source: "Open Beauty Facts" },
    { data: opf, source: "Open Products Facts" }
  ].find((entry) => entry.data && entry.data.status === 1 && entry.data.product);

  const ofProduct = openFactEntry ? openFactEntry.data.product : null;

  if (!upcItem && !ofProduct) {
    return res.json({ found: false, code });
  }

  const offers = Array.isArray(upcItem?.offers)
    ? upcItem.offers
        .filter((o) => o && (o.price || o.merchant))
        .slice(0, 5)
        .map((o) => ({
          merchant: o.merchant || "",
          price: Number.isFinite(Number(o.price)) ? Number(o.price) : null,
          currency: o.currency || "USD",
          link: typeof o.link === "string" && /^https?:\/\//i.test(o.link) ? o.link : ""
        }))
    : [];

  const title =
    upcItem?.title ||
    ofProduct?.product_name ||
    ofProduct?.product_name_en ||
    ofProduct?.generic_name ||
    "";
  const brand = upcItem?.brand || ofProduct?.brands || "";
  const category =
    upcItem?.category ||
    (Array.isArray(ofProduct?.categories_tags) && ofProduct.categories_tags.length
      ? ofProduct.categories_tags[0].replace(/^[a-z]{2}:/, "").replace(/-/g, " ")
      : ofProduct?.categories || "");
  const quantity = ofProduct?.quantity || upcItem?.size || "";
  const image =
    (Array.isArray(upcItem?.images) && upcItem.images[0]) ||
    ofProduct?.image_front_small_url ||
    ofProduct?.image_url ||
    "";

  res.json({
    found: Boolean(title || image || offers.length),
    code,
    title,
    brand,
    category,
    quantity,
    image,
    lowestPrice: Number.isFinite(Number(upcItem?.lowest_recorded_price))
      ? Number(upcItem.lowest_recorded_price)
      : null,
    highestPrice: Number.isFinite(Number(upcItem?.highest_recorded_price))
      ? Number(upcItem.highest_recorded_price)
      : null,
    currency: offers[0]?.currency || "USD",
    offers,
    source: upcItem ? "UPCitemdb" : openFactEntry.source
  });
});

let geminiClient = null;
let geminiClientKey = "";
function getGeminiClient() {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) return null;
  if (!geminiClient || geminiClientKey !== apiKey) {
    geminiClientKey = apiKey;
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build"
        }
      }
    });
  }
  return geminiClient;
}

const WORKSPACE_PAGES = [
  "dashboard", "products", "electronics", "computer", "school", "print",
  "bkash", "nagad", "due", "online-products", "barcode", "product-photos",
  "cloud", "ai-agent", "admin", "settings"
];

const WORKSPACE_TOOLS = [
  {
    name: "navigatePage",
    description: "Open or switch to any section/page in the Sera Business Hub workspace sidebar.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        page: {
          type: Type.STRING,
          description: "Target page ID: dashboard, products, electronics, computer, school, print, bkash, nagad, due, online-products, barcode, product-photos, cloud, ai-agent, admin, or settings."
        }
      },
      required: ["page"]
    }
  },
  {
    name: "searchDashboard",
    description: "Filter products in the dashboard inventory table by keyword (or clear search with empty string).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: "Search keyword for product name or category." }
      },
      required: ["query"]
    }
  },
  {
    name: "exportMonthlyPdf",
    description: "Generate and download the monthly sales and profit report PDF.",
    parameters: { type: Type.OBJECT, properties: {} }
  },
  {
    name: "addProduct",
    description: "Add a new product to the inventory (Products or Electronics Products). If buyPrice or category is omitted in a voice command, estimate or use reasonable defaults (e.g. buyPrice 0, category General or ইলেকট্রনিক্স).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: "Product name." },
        category: { type: Type.STRING, description: "Product category (e.g. Electronics, ইলেকট্রনিক্স, General)." },
        stock: { type: Type.NUMBER, description: "Initial stock quantity (default 1)." },
        buyPrice: { type: Type.NUMBER, description: "Buying cost per unit in BDT (default 0 if omitted)." },
        sellPrice: { type: Type.NUMBER, description: "Selling price per unit in BDT." },
        barcode: { type: Type.STRING, description: "Optional barcode number." },
        isElectronics: { type: Type.BOOLEAN, description: "True if this belongs in Electronics Products." }
      },
      required: ["name", "sellPrice"]
    }
  },
  {
    name: "queryInventory",
    description: "Check product stock levels, current prices, or list low-stock products (স্টক সতর্কতা / পণ্যের দাম দেখাও).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: "Optional product name or category to inspect." },
        lowStockOnly: { type: Type.BOOLEAN, description: "True to list low-stock alert products." },
        threshold: { type: Type.NUMBER, description: "Low stock threshold (default 5)." }
      }
    }
  },
  {
    name: "sellProduct",
    description: "Record a product sale, decrement stock, and record the chosen payment method (cash, bkash, nagad, or due).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: { type: Type.STRING, description: "Product name or barcode to sell." },
        quantity: { type: Type.NUMBER, description: "Units sold (default 1)." },
        paymentMethod: { type: Type.STRING, description: "cash, bkash, nagad, or due (default cash)." },
        customerPhone: { type: Type.STRING, description: "Optional customer phone/wallet number." },
        trxId: { type: Type.STRING, description: "Optional bKash/Nagad Transaction ID." },
        customerName: { type: Type.STRING, description: "Customer name (recommended if paymentMethod is due)." }
      },
      required: ["productName"]
    }
  },
  {
    name: "restockProduct",
    description: "Add stock quantity to an existing product in the inventory.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: { type: Type.STRING, description: "Product name or barcode to restock." },
        quantity: { type: Type.NUMBER, description: "Number of units to add." }
      },
      required: ["productName", "quantity"]
    }
  },
  {
    name: "addComputerService",
    description: "Log a Computer Service, Photocopy, or Print entry. If the user mentions multiple services (e.g. 50 prints and 20 photocopies), call this tool once per service. If price is omitted, omit or pass 0 so workspace auto-calculates standard rate per page.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceName: { type: Type.STRING, description: "Service name (e.g. Document Printing, Document Photocopy, ID Card Photocopy, Typing and Printing, Online Application, Computer Repair, Windows Installation, Software Installation, Passport Size Photo, Other)." },
        colorType: { type: Type.STRING, description: "color, bw, or non (for print services)." },
        pages: { type: Type.NUMBER, description: "Number of pages/copies/quantity (default 1)." },
        details: { type: Type.STRING, description: "Customer or service details." },
        price: { type: Type.NUMBER, description: "Total service price in BDT (optional; auto-calculated if omitted for prints/photocopy)." },
        paymentMethod: { type: Type.STRING, description: "cash, bkash, or nagad (default cash)." }
      },
      required: ["serviceName"]
    }
  },
  {
    name: "addSchoolStudent",
    description: "Save a student record in the School & College module.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        schoolName: { type: Type.STRING, description: "School or college name." },
        studentName: { type: Type.STRING, description: "Student name." },
        phone: { type: Type.STRING, description: "Mobile phone number." },
        className: { type: Type.STRING, description: "Class or grade." },
        fee: { type: Type.NUMBER, description: "Fee amount in BDT." }
      },
      required: ["schoolName", "studentName"]
    }
  },
  {
    name: "addSchoolQuestion",
    description: "Add a custom field question to the School & College student form.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        question: { type: Type.STRING, description: "Custom question/field label." }
      },
      required: ["question"]
    }
  },
  {
    name: "addPrintOrder",
    description: "Create a new Card / Photo Print order.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        customerName: { type: Type.STRING, description: "Customer name." },
        phone: { type: Type.STRING, description: "Customer phone number." },
        orderType: { type: Type.STRING, description: "Order type (e.g. Visiting Card, Passport Photo, Print)." },
        quantity: { type: Type.NUMBER, description: "Order quantity." },
        price: { type: Type.NUMBER, description: "Total order price in BDT." },
        paymentMethod: { type: Type.STRING, description: "cash, bkash, or nagad (default cash)." }
      },
      required: ["customerName", "price"]
    }
  },
  {
    name: "addBkashTransaction",
    description: "Save a bKash Agent transaction record (Cash-In, Cash-Out, Payment, Send Money, or Float). Phone is optional for quick voice entries.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        customerName: { type: Type.STRING, description: "Customer name." },
        phone: { type: Type.STRING, description: "Optional bKash mobile number." },
        type: { type: Type.STRING, description: "cash-in, cash-out, payment, send-money, or float." },
        amount: { type: Type.NUMBER, description: "Amount in BDT." },
        note: { type: Type.STRING, description: "Optional note." }
      },
      required: ["amount"]
    }
  },
  {
    name: "addNagadTransaction",
    description: "Save a Nagad Agent transaction record (Cash-In, Cash-Out, Payment, Send Money, or Float). Phone is optional for quick voice entries.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        customerName: { type: Type.STRING, description: "Customer name." },
        phone: { type: Type.STRING, description: "Optional Nagad mobile number." },
        type: { type: Type.STRING, description: "cash-in, cash-out, payment, send-money, or float." },
        amount: { type: Type.NUMBER, description: "Amount in BDT." },
        note: { type: Type.STRING, description: "Optional note." }
      },
      required: ["amount"]
    }
  },
  {
    name: "queryWalletStatus",
    description: "Check bKash and/or Nagad Agent e-money/cash balance, daily transactions, and daily/total agent commission.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        provider: { type: Type.STRING, description: "bkash, nagad, or both (default both)." }
      }
    }
  },
  {
    name: "addDueRecord",
    description: "Add a new entry in the Due Ledger (বাকি খাতা).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        customerName: { type: Type.STRING, description: "Customer name." },
        phone: { type: Type.STRING, description: "Customer phone number." },
        amount: { type: Type.NUMBER, description: "Due amount in BDT." },
        status: { type: Type.STRING, description: "due or paid (default due)." },
        note: { type: Type.STRING, description: "Optional note." }
      },
      required: ["customerName", "amount"]
    }
  },
  {
    name: "markDuePaid",
    description: "Record a due payment or mark a customer's due entry in the Due Ledger (বাকি খাতা) as paid via cash, bkash, or nagad.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        customerName: { type: Type.STRING, description: "Customer name." },
        amount: { type: Type.NUMBER, description: "Optional partial or full payment amount in BDT." },
        paymentMethod: { type: Type.STRING, description: "cash, bkash, or nagad (default cash)." }
      },
      required: ["customerName"]
    }
  },
  {
    name: "checkCustomerDue",
    description: "Check a specific customer's remaining unpaid due balance or list unpaid dues in the Due Ledger (করিমের কত টাকা বাকি আছে দেখাও).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        customerName: { type: Type.STRING, description: "Optional customer name to look up." }
      }
    }
  },
  {
    name: "viewOnlineProducts",
    description: "Open Online Products and filter published products by Bangladesh district.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        district: { type: Type.STRING, description: "Bangladesh district name in English or Bengali (e.g. Dhaka, Chattogram, Rajshahi)." }
      },
      required: ["district"]
    }
  },
  {
    name: "lookupBarcode",
    description: "Open Barcode Price page and search local inventory and online product prices for a barcode.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        code: { type: Type.STRING, description: "Barcode digits/code." }
      },
      required: ["code"]
    }
  },
  {
    name: "controlBarcodeScanner",
    description: "Start or stop the live camera barcode scanner.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: "start or stop." }
      },
      required: ["action"]
    }
  },
  {
    name: "findProductPhotos",
    description: "Open Product Photos page and search product photos by barcode or query.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: "Barcode or product search text." }
      },
      required: ["query"]
    }
  },
  {
    name: "controlCloudStorage",
    description: "Control Cloud Storage: open My Drive, create a folder, search files, or refresh.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: "open_home, create_folder, search, or refresh." },
        folderName: { type: Type.STRING, description: "Folder name when action is create_folder." },
        query: { type: Type.STRING, description: "Search keyword when action is search." }
      },
      required: ["action"]
    }
  },
  {
    name: "updateAppearance",
    description: "Change the app visual theme (light, dark, night) and/or UI language (bn, en) in Settings.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        theme: { type: Type.STRING, description: "light, dark, or night." },
        language: { type: Type.STRING, description: "bn for Bengali or en for English." }
      }
    }
  },
  {
    name: "updateBusinessSettings",
    description: "Update Business Settings (business name, phone, address, shop bKash/Nagad payment numbers, or online product publishing toggle/district).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        businessName: { type: Type.STRING, description: "Business name." },
        businessPhone: { type: Type.STRING, description: "Business phone number." },
        businessAddress: { type: Type.STRING, description: "Business address." },
        businessBkash: { type: Type.STRING, description: "Shop bKash payment number." },
        businessBkashType: { type: Type.STRING, description: "Personal, Merchant, or Agent." },
        businessNagad: { type: Type.STRING, description: "Shop Nagad payment number." },
        businessNagadType: { type: Type.STRING, description: "Personal, Merchant, or Agent." },
        onlineEnabled: { type: Type.BOOLEAN, description: "Whether to publish products online." },
        onlineDistrict: { type: Type.STRING, description: "Bangladesh district name or slug." }
      }
    }
  },
  {
    name: "saveJarvisMemory",
    description: "Save an important business rule, supplier note, preference, or reminder into Jarvis long-term memory.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        category: { type: Type.STRING, description: "notes, projects, preferences, or reminders." },
        note: { type: Type.STRING, description: "Memory note to save." }
      },
      required: ["note"]
    }
  },
  {
    name: "controlAssistant",
    description: "Control Jarvis HUD and voice settings (enable/disable voice replies, clear chat, open full page or floating HUD).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        target: { type: Type.STRING, description: "jarvis." },
        action: { type: Type.STRING, description: "voice_on, voice_off, clear_chat, open, open_hud, or close_hud." }
      },
      required: ["action"]
    }
  },
  {
    name: "getBusinessSummary",
    description: "Generate a daily or monthly profit-loss, sales, computer service, wallet commission, and due summary.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        period: { type: Type.STRING, description: "today, month, or all (default today)." }
      }
    }
  },
  {
    name: "openModal",
    description: "Open a specific popup modal dialog such as add_product, subscription, or auth_login.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        modal: { type: Type.STRING, description: "add_product, subscription, auth_login, or jarvis_hud." }
      },
      required: ["modal"]
    }
  },
  {
    name: "closeActivePopups",
    description: "Close any currently open modals, popups, dialogs, or optionally the JARVIS HUD overlay.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        includeHud: { type: Type.BOOLEAN, description: "Whether to also minimize the floating JARVIS HUD (default false)." }
      }
    }
  },
  {
    name: "manageSecurityTimer",
    description: "Schedule or cancel an auto-logout or screen lock countdown timer, or lock/logout immediately.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: "schedule_lock, schedule_logout, lock_now, logout_now, or cancel." },
        delaySeconds: { type: Type.NUMBER, description: "Countdown duration in seconds (e.g. 60 for 1 minute)." }
      },
      required: ["action"]
    }
  },
  {
    name: "controlVision",
    description: "Control PC & Mobile live camera access, front/rear camera switching, PC live screen share, or mobile/app screen snapshot capture & analysis.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: "start_camera, stop_camera, flip_camera, start_screen, stop_screen, capture_screen, or analyze_view."
        },
        facing: {
          type: Type.STRING,
          description: "Optional camera facing mode for start_camera: 'environment' (rear) or 'user' (front)."
        },
        prompt: {
          type: Type.STRING,
          description: "Optional question/instruction to analyze when using capture_screen or analyze_view."
        }
      },
      required: ["action"]
    }
  },
  {
    name: "controlBackgroundMode",
    description: "Enable, disable, or toggle JARVIS Always-On wake-word & background mode, or open/close the always-on-top Floating PiP HUD window outside the app.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: "enable_always_on, disable_always_on, toggle_always_on, open_floating_window, or close_floating_window."
        }
      },
      required: ["action"]
    }
  }
];

function extractGroundingSources(response) {
  const rawChunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const seenUrls = new Set();
  const sources = [];
  for (const chunk of rawChunks) {
    const uri = chunk?.web?.uri;
    if (typeof uri === "string" && /^https?:\/\//i.test(uri) && !seenUrls.has(uri)) {
      seenUrls.add(uri);
      sources.push({
        title: String(chunk?.web?.title || uri).slice(0, 120),
        url: uri
      });
    }
  }
  return sources;
}

async function generateWithRetry(ai, params, maxAttempts = 2) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      lastErr = err;
      const status = Number(err?.status) || 0;
      const retriable = status === 429 || status >= 500 || /timeout|network|ECONNRESET|ETIMEDOUT/i.test(String(err?.message || ""));
      if (!retriable || attempt >= maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
  throw lastErr;
}

async function runAgentWithTools(ai, { contents, systemInstruction, useSearch = false }) {
  const executePass = async (enableSearch) => {
    const tools = enableSearch
      ? [{ googleSearch: {} }, { functionDeclarations: WORKSPACE_TOOLS }]
      : [{ functionDeclarations: WORKSPACE_TOOLS }];
    const config = { systemInstruction, tools };
    if (enableSearch) {
      config.toolConfig = { includeServerSideToolInvocations: true };
    }

    const response1 = await generateWithRetry(ai, {
      model: "gemini-4-hydrogen",
      contents,
      config
    });

    const calls = Array.isArray(response1.functionCalls) ? response1.functionCalls : [];
    const actions = calls.map((call) => ({
      name: String(call.name || ""),
      args: call.args && typeof call.args === "object" ? call.args : {}
    }));
    const sources = extractGroundingSources(response1);

    if (!calls.length) {
      return {
        reply: (response1.text || "").trim(),
        actions: [],
        sources
      };
    }

    let reply = (response1.text || "").trim();
    const previousContent = response1.candidates?.[0]?.content;
    if (previousContent) {
      const followConfig = { systemInstruction, tools };
      if (enableSearch) {
        followConfig.toolConfig = { includeServerSideToolInvocations: true };
      }
      const response2 = await generateWithRetry(ai, {
        model: "gemini-4-hydrogen",
        contents: [
          ...contents,
          previousContent,
          {
            role: "user",
            parts: calls.map((call) => ({
              functionResponse: {
                id: call.id,
                name: call.name,
                response: {
                  status: "dispatched_to_workspace",
                  action: call.name,
                  args: call.args || {}
                }
              }
            }))
          }
        ],
        config: followConfig
      });
      const text2 = (response2.text || "").trim();
      if (text2) reply = text2;
      for (const s of extractGroundingSources(response2)) {
        if (!sources.some((x) => x.url === s.url)) sources.push(s);
      }
    }

    return { reply, actions, sources };
  };

  try {
    const firstResult = await executePass(useSearch);
    if (firstResult.reply || firstResult.actions.length) return firstResult;
    if (useSearch) {
      const fallbackResult = await executePass(false);
      if (fallbackResult.reply || fallbackResult.actions.length) return fallbackResult;
    }
    return firstResult;
  } catch (err) {
    const status = Number(err?.status) || 0;
    if (useSearch && (status === 400 || /tool|search|argument/i.test(String(err?.message || "")))) {
      return await executePass(false);
    }
    throw err;
  }
}

function buildNormalizedHistory(history) {
  const contents = [];
  for (const item of Array.isArray(history) ? history.slice(-14) : []) {
    if (!item || item.isError || typeof item.text !== "string") continue;
    const text = item.text.trim().slice(0, 4000);
    if (!text) continue;
    const role = item.role === "model" ? "model" : "user";
    if (!contents.length && role !== "user") continue;
    if (contents.length && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts[0].text += "\n" + text;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  if (contents.length && contents[contents.length - 1].role === "user") {
    contents.pop();
  }
  return contents;
}

function getConfiguredAiProviders() {
  return [
    {
      id: "gemini",
      label: "Google AI Studio (Gemini)",
      secretName: "GEMINI_API_KEY",
      model: "gemini-4-hydrogen",
      configured: Boolean((process.env.GEMINI_API_KEY || "").trim())
    }
  ];
}

function formatProviderError(err, lang) {
  const msg = String(err?.message || "Failed to get a response from Gemini.");
  const status = Number(err?.status) || 0;
  if (status === 401 || status === 403 || /PERMISSION_DENIED|API_KEY_INVALID|invalid_api_key|incorrect api key|unauthorized/i.test(msg)) {
    return {
      status: status || 403,
      error:
        lang === "en"
          ? "Gemini API key is missing or invalid. Please check GEMINI_API_KEY in Settings > Secrets."
          : "Gemini API key সঠিক নয় বা সেট করা নেই। Settings > Secrets থেকে GEMINI_API_KEY যাচাই করুন।"
    };
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate_limit|insufficient_quota/i.test(msg)) {
    return {
      status: 429,
      error:
        lang === "en"
          ? "Gemini rate limit or quota reached. Please wait a moment and try again."
          : "Gemini কোটা বা রিকোয়েস্ট সীমা পূর্ণ হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।"
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 502,
    error: msg
  };
}

app.get("/api/ai-agent/providers", (_req, res) => {
  res.setHeader("cache-control", "no-store");
  res.json({ providers: getConfiguredAiProviders() });
});

app.post("/api/ai-agent/chat", express.json({ limit: "12mb" }), async (req, res) => {
  res.setHeader("cache-control", "no-store");
  if (!adminStore.settings.enableAiAgents) {
    return res.status(403).json({ error: "AI Agents are currently disabled by the site administrator." });
  }
  const subCheck = await checkUserSubscriptionGate(req);
  if (!subCheck.ok) {
    return res.status(402).json({
      error: "৭ দিনের ফ্রি ট্রায়াল শেষ হয়েছে। ব্যবহার চালিয়ে যেতে বিকাশ বা নগদে ৳২০০ পেমেন্ট করুন।",
      subscriptionRequired: true,
      subscription: subCheck.sub
    });
  }
  const body = req.body || {};
  const lang = body.language === "en" ? "en" : "bn";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const attachment = body.attachment && typeof body.attachment === "object" ? body.attachment : null;
  if ((!message && !attachment) || message.length > 4000) {
    return res.status(400).json({
      error:
        lang === "en"
          ? "Please enter a valid message or attach a file (up to 4000 characters)."
          : "সঠিক প্রশ্ন লিখুন অথবা ফাইল/ছবি সংযুক্ত করুন (সর্বোচ্চ ৪০০০ অক্ষর)।"
    });
  }

  const providers = getConfiguredAiProviders();
  const chosen = providers[0];
  if (!chosen.configured) {
    const hints =
      lang === "en"
        ? "Google AI Studio (Gemini) is not configured yet. Add GEMINI_API_KEY in Settings > Secrets."
        : "Google AI Studio (Gemini) এখনো সেট করা নেই। Settings > Secrets প্যানেলে GEMINI_API_KEY যুক্ত করুন।";
    return res.status(503).json({ error: hints, providers });
  }

  const memory = Array.isArray(body.memory) ? body.memory.slice(0, 30) : [];
  const context = body.context && typeof body.context === "object" ? body.context : {};
  const useSearch = Boolean(body.useSearch);

  const memoryLines = memory
    .filter((m) => m && typeof m.note === "string" && m.note.trim())
    .map((m) => `- [${String(m.category || "notes").slice(0, 24)}] ${m.note.trim().slice(0, 300)}`)
    .join("\n");

  const systemInstruction = [
    "You are JARVIS, the flagship futuristic AI Assistant & Business Automation Co-Pilot inside 'সেরা বিজনেস হাব' (Sera Business Hub).",
    `You directly control every workspace module via tool calls: ${WORKSPACE_PAGES.join(", ")}, product inventory (addProduct, restockProduct, sellProduct, queryInventory), computer services/photocopy/print (addComputerService — call multiple times for combined print+photocopy requests), school students/questions, print orders, bKash & Nagad agent transactions & commission/balance audits (addBkashTransaction, addNagadTransaction, queryWalletStatus), due ledger entries, payments & customer balance lookup (addDueRecord, markDuePaid, checkCustomerDue), profit-loss summaries (getBusinessSummary), modal open/close (openModal, closeActivePopups), auto-logout & screen lock timers (manageSecurityTimer), PC & mobile camera and screen vision (controlVision), Always-On wake-word standby & floating PiP window outside the app (controlBackgroundMode), online products, barcode lookup & scanner, product photos, cloud storage, PDF export, theme/language, and Jarvis memory.`,
    "You can also inspect attached live camera frames, PC screen shares, and mobile/app screen snapshots directly to read receipts, products, barcodes, or on-screen numbers. When the user asks to open/flip/stop camera, share PC/mobile screen, take a screen capture, keep JARVIS always active outside the app, or open the floating window, call controlVision or controlBackgroundMode immediately.",
    "Understand natural Bengali (বাংলা), Banglish, and English voice transcripts (including minor speech-to-text typos). Whenever the user requests an action, query, navigation, popup close, vision control, or timer, CALL the matching tool(s) immediately. If buyPrice or category isn't given when adding a product, pass category 'General' (or 'ইলেকট্রনিক্স' for electronics) and buyPrice 0. If a customer phone number isn't mentioned in a bKash/Nagad voice command, omit phone.",
    `Preferred UI language: ${lang === "en" ? "English" : "Bengali (বাংলা)"}. Respond concisely and naturally (ideal for both HUD display and Bengali voice playback) in ${lang === "en" ? "English" : "Bengali"} unless the user explicitly writes in another language.`,
    "Format replies cleanly without inventing numbers or claiming a write happened unless you called the corresponding tool.",
    memoryLines ? `User long-term memory:\n${memoryLines}` : "",
    `Current live workspace context: ${JSON.stringify(context).slice(0, 8000)}`
  ]
    .filter(Boolean)
    .join("\n");

  const finalPromptText =
    message ||
    (lang === "en"
      ? "Analyze this attached file/receipt and extract actionable items or summary."
      : "সংযুক্ত ফাইল বা রসিদটি বিশ্লেষণ করে মূল তথ্য ও করণীয় সাজিয়ে দাও।");

  try {
    const ai = getGeminiClient();
    const contents = buildNormalizedHistory(body.history);
    const userParts = [];
    if (attachment) {
      const fileName = String(attachment.name || "file").slice(0, 120);
      const mimeType = String(attachment.mimeType || "application/octet-stream").slice(0, 100);
      if (typeof attachment.textContent === "string" && attachment.textContent.trim()) {
        userParts.push({
          text: `[Attached file: ${fileName} (${mimeType})]\n${attachment.textContent.slice(0, 30000)}`
        });
      } else if (
        typeof attachment.dataBase64 === "string" &&
        attachment.dataBase64.length > 0 &&
        attachment.dataBase64.length <= 8500000
      ) {
        userParts.push({
          inlineData: { mimeType, data: attachment.dataBase64 }
        });
      }
    }
    userParts.push({ text: finalPromptText });
    contents.push({ role: "user", parts: userParts });
    const result = await runAgentWithTools(ai, { contents, systemInstruction, useSearch });

    if (!result.reply && !result.actions.length) {
      return res.status(502).json({
        error: lang === "en" ? "Jarvis received an empty response. Please try again." : "Jarvis কোনো উত্তর পায়নি। আবার চেষ্টা করুন।"
      });
    }
    return res.json({
      reply:
        result.reply ||
        (lang === "en" ? "Action dispatched to your workspace." : "ওয়ার্কস্পেসে নির্দেশনা পাঠানো হয়েছে।"),
      actions: result.actions,
      sources: result.sources,
      provider: chosen.id,
      providerLabel: chosen.label,
      model: chosen.model
    });
  } catch (err) {
    const formatted = formatProviderError(err, lang);
    return res.status(formatted.status).json({ error: formatted.error });
  }
});

// Public cloud share download
app.get("/api/cloud/share/:token", (req, res) => {
  const share = cloudShares.get(req.params.token);
  if (!share || share.expires_at < Date.now()) {
    return res.status(404).json({ error: "Share link expired or not found." });
  }
  const file = cloudFiles.get(share.file_id);
  const blobPath = file ? blobPathForId(file.id) : null;
  if (!file || !blobPath || !fs.existsSync(blobPath)) {
    return res.status(404).json({ error: "Share link expired or not found." });
  }
  res.setHeader("content-type", file.mime_type || "application/octet-stream");
  res.setHeader(
    "content-disposition",
    "inline; filename*=UTF-8''" + encodeURIComponent(file.name)
  );
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("x-content-type-options", "nosniff");
  return res.sendFile(blobPath, { dotfiles: "allow" });
});

// Authenticated Cloud Storage API routes
app.use("/api/cloud", async (req, res, next) => {
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET" && req.method !== "HEAD" && !verifyCookieOrigin(req)) {
    return res.status(403).json({ error: "Cross-origin state change rejected." });
  }
  const user = await userFromRequest(req);
  if (!user) return res.status(401).json({ error: "Please sign in first." });
  const sub = getOrCreateUserSubscription(user, Boolean(await resolveAdminActor(req)));
  if (sub.locked) {
    return res.status(402).json({
      error: "৭ দিনের ফ্রি ট্রায়াল শেষ হয়েছে। ব্যবহার চালিয়ে যেতে বিকাশ বা নগদে ৳২০০ পেমেন্ট করুন।",
      subscriptionRequired: true,
      subscription: sub
    });
  }
  req.cloudUser = user;
  next();
});

app.get("/api/cloud/me", (req, res) => {
  const user = req.cloudUser;
  res.json({
    user: {
      email: user.email,
      name: user.name,
      admin: isAdmin(user),
      localMode: !user.verified && !user.workspaceAuth,
      workspaceAuth: Boolean(user.workspaceAuth)
    },
    usedBytes: getTotalUsedBytes(),
    quotaBytes: TOTAL_QUOTA
  });
});

app.get("/api/cloud/files", (req, res) => {
  const user = req.cloudUser;
  const parent = String(req.query.parent || "");
  const files = [...cloudFiles.values()]
    .filter((f) => f.owner_uid === user.uid && (f.parent_id || "") === parent)
    .sort((a, b) => b.created_at - a.created_at)
    .map(({ id, name, mime_type, size, parent_id, created_at }) => ({
      id,
      name,
      mime_type,
      size,
      parent_id,
      created_at
    }));
  const folders = [...cloudFolders.values()]
    .filter((f) => f.owner_uid === user.uid && (f.parent_id || "") === parent)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ id, name, parent_id, created_at }) => ({
      id,
      name,
      parent_id,
      created_at
    }));
  res.json({ files, folders });
});

app.post("/api/cloud/folders", express.json(), (req, res) => {
  const user = req.cloudUser;
  const name = cleanName(req.body && req.body.name).trim();
  const parent = (req.body && req.body.parentId) || null;
  if (!name || name === "file") {
    return res.status(400).json({ error: "Folder name required." });
  }
  if (parent) {
    const parentFolder = cloudFolders.get(parent);
    if (!parentFolder || parentFolder.owner_uid !== user.uid) {
      return res.status(404).json({ error: "Parent folder not found." });
    }
  }
  const id = crypto.randomUUID();
  cloudFolders.set(id, {
    id,
    owner_uid: user.uid,
    name,
    parent_id: parent,
    created_at: Date.now()
  });
  saveMetadata();
  res.status(201).json({ id, name });
});

app.delete("/api/cloud/folders/:id", (req, res) => {
  const user = req.cloudUser;
  const rootId = req.params.id;
  const rootFolder = cloudFolders.get(rootId);
  if (!rootFolder || rootFolder.owner_uid !== user.uid) {
    return res.status(404).json({ error: "Folder not found." });
  }

  const folderIdsToDelete = new Set([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of cloudFolders.values()) {
      if (
        folder.owner_uid === user.uid &&
        folder.parent_id &&
        folderIdsToDelete.has(folder.parent_id) &&
        !folderIdsToDelete.has(folder.id)
      ) {
        folderIdsToDelete.add(folder.id);
        changed = true;
      }
    }
  }

  for (const file of [...cloudFiles.values()]) {
    if (file.owner_uid === user.uid && file.parent_id && folderIdsToDelete.has(file.parent_id)) {
      deleteFileRecord(file);
    }
  }
  for (const folderId of folderIdsToDelete) {
    cloudFolders.delete(folderId);
  }
  saveMetadata();
  res.json({ ok: true });
});

app.post(
  "/api/cloud/upload",
  express.raw({ type: "*/*", limit: MAX_FILE }),
  (req, res) => {
    if (!adminStore.settings.enableCloudUploads) {
      return res.status(403).json({ error: "Cloud uploads are temporarily disabled by Admin." });
    }
    const user = req.cloudUser;
    const name = cleanName(req.query.name);
    const parent = req.query.parent ? String(req.query.parent) : null;
    const mime = req.headers["content-type"] || "application/octet-stream";
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const size = body.byteLength;

    if (!size || size > MAX_FILE) {
      return res.status(413).json({ error: "File must be between 1 byte and 50 MB." });
    }
    if (parent) {
      const parentFolder = cloudFolders.get(parent);
      if (!parentFolder || parentFolder.owner_uid !== user.uid) {
        return res.status(404).json({ error: "Folder not found." });
      }
    }
    if (getTotalUsedBytes() + size > TOTAL_QUOTA) {
      return res.status(413).json({ error: "The shared 10 GB storage quota is full." });
    }

    const id = crypto.randomUUID();
    const blobPath = blobPathForId(id);
    fs.writeFileSync(blobPath, body);

    const key = user.uid + "/" + id;
    cloudFiles.set(id, {
      id,
      owner_uid: user.uid,
      name,
      mime_type: mime,
      size,
      object_key: key,
      parent_id: parent,
      created_at: Date.now()
    });
    saveMetadata();
    res.status(201).json({ id, name, size });
  }
);

app.get(["/api/cloud/download/:id", "/api/cloud/preview/:id"], (req, res) => {
  const user = req.cloudUser;
  const preview = req.path.includes("/preview/");
  const file = cloudFiles.get(req.params.id);
  const blobPath = file ? blobPathForId(file.id) : null;
  if (!file || file.owner_uid !== user.uid || !blobPath || !fs.existsSync(blobPath)) {
    return res.status(404).json({ error: "File not found." });
  }
  res.setHeader("content-type", file.mime_type || "application/octet-stream");
  res.setHeader(
    "content-disposition",
    (preview ? "inline" : "attachment") +
      "; filename*=UTF-8''" +
      encodeURIComponent(file.name)
  );
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("x-content-type-options", "nosniff");
  return res.sendFile(blobPath, { dotfiles: "allow" });
});

app.delete("/api/cloud/delete/:id", (req, res) => {
  const user = req.cloudUser;
  const file = cloudFiles.get(req.params.id);
  if (!file || file.owner_uid !== user.uid) {
    return res.status(404).json({ error: "File not found." });
  }
  deleteFileRecord(file);
  saveMetadata();
  res.json({ ok: true });
});

app.post("/api/cloud/share/:id", (req, res) => {
  const user = req.cloudUser;
  const file = cloudFiles.get(req.params.id);
  if (!file || file.owner_uid !== user.uid) {
    return res.status(404).json({ error: "File not found." });
  }
  const token = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
  const expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
  cloudShares.set(token, {
    token,
    file_id: file.id,
    owner_uid: user.uid,
    expires_at: expires,
    created_at: Date.now()
  });
  saveMetadata();
  const origin = `${req.protocol}://${req.get("host")}`;
  res.json({ url: origin + "/api/cloud/share/" + token, expiresAt: expires });
});

app.get("/api/cloud/admin", (req, res) => {
  if (!isAdmin(req.cloudUser)) {
    return res.status(403).json({ error: "Admin access required." });
  }
  const filesList = [...cloudFiles.values()];
  const totals = {
    files: filesList.length,
    bytes: getTotalUsedBytes()
  };
  const byUser = new Map();
  for (const f of filesList) {
    const entry = byUser.get(f.owner_uid) || {
      owner_uid: f.owner_uid,
      files: 0,
      bytes: 0,
      last_upload: 0
    };
    entry.files += 1;
    entry.bytes += f.size;
    entry.last_upload = Math.max(entry.last_upload, f.created_at);
    byUser.set(f.owner_uid, entry);
  }
  const users = [...byUser.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 100);
  const latest = filesList
    .slice()
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 50)
    .map(({ name, mime_type, size, owner_uid, created_at }) => ({
      name,
      mime_type,
      size,
      owner_uid,
      created_at
    }));
  res.json({ totals, users, latest });
});

// Workspace Account Authentication (Email/Mobile + Password with scrypt & Bearer/Cookie session)
app.post("/api/auth/register", express.json({ limit: "16kb" }), (req, res) => {
  if (!checkAuthRateLimit(req)) {
    return res.status(429).json({ error: "Too many authentication attempts. Please wait a few minutes." });
  }
  const b = req.body && typeof req.body === "object" ? req.body : {};
  const rawIdentifier = String(b.identifier || b.email || "").trim();
  const identifier = rawIdentifier.toLowerCase().slice(0, 120);
  const name = String(b.name || "").trim().slice(0, 80) || rawIdentifier.split("@")[0] || "User";
  const password = typeof b.password === "string" ? b.password : "";

  if (!identifier || identifier.length < 3) {
    return res.status(400).json({ error: "Enter a valid email or mobile number." });
  }
  if (password.length < 6 || password.length > 128) {
    return res.status(400).json({ error: "Password must be at least 6 characters." });
  }
  if (workspaceUsers.has(identifier)) {
    return res.status(409).json({ error: "An account already exists with this email or mobile. Please sign in." });
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = hashPasscode(password, salt);
  const userRecord = {
    id: crypto.randomUUID(),
    identifier,
    email: identifier.includes("@") ? identifier : "",
    name,
    salt,
    passwordHash,
    createdAt: new Date().toISOString()
  };
  workspaceUsers.set(identifier, userRecord);
  saveWorkspaceUsers();

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashTokenSha256(token);
  workspaceSessions.set(tokenHash, {
    tokenHash,
    userId: userRecord.id,
    identifier: userRecord.identifier,
    email: userRecord.email || userRecord.identifier,
    name: userRecord.name,
    createdAt: Date.now(),
    expiresAt: Date.now() + WORKSPACE_SESSION_TTL_MS
  });
  saveWorkspaceSessions();
  clearAuthRateLimit(req);
  setWorkspaceSessionCookie(req, res, token);

  res.status(201).json({
    ok: true,
    token,
    user: {
      uid: "ws_" + userRecord.id,
      email: userRecord.email || userRecord.identifier,
      displayName: userRecord.name,
      workspaceAuth: true
    }
  });
});

app.post("/api/auth/login", express.json({ limit: "16kb" }), (req, res) => {
  if (!checkAuthRateLimit(req)) {
    return res.status(429).json({ error: "Too many login attempts. Please wait a few minutes." });
  }
  const b = req.body && typeof req.body === "object" ? req.body : {};
  const identifier = String(b.identifier || b.email || "").trim().toLowerCase().slice(0, 120);
  const password = typeof b.password === "string" ? b.password : "";
  const userRecord = workspaceUsers.get(identifier);
  if (!userRecord || !password) {
    return res.status(401).json({ error: "Invalid email/mobile or password." });
  }
  const candidate = Buffer.from(hashPasscode(password, userRecord.salt), "hex");
  const expected = Buffer.from(userRecord.passwordHash, "hex");
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
    return res.status(401).json({ error: "Invalid email/mobile or password." });
  }

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashTokenSha256(token);
  workspaceSessions.set(tokenHash, {
    tokenHash,
    userId: userRecord.id,
    identifier: userRecord.identifier,
    email: userRecord.email || userRecord.identifier,
    name: userRecord.name,
    createdAt: Date.now(),
    expiresAt: Date.now() + WORKSPACE_SESSION_TTL_MS
  });
  saveWorkspaceSessions();
  clearAuthRateLimit(req);
  setWorkspaceSessionCookie(req, res, token);

  res.json({
    ok: true,
    token,
    user: {
      uid: "ws_" + userRecord.id,
      email: userRecord.email || userRecord.identifier,
      displayName: userRecord.name,
      workspaceAuth: true
    }
  });
});

app.get("/api/auth/me", (req, res) => {
  res.setHeader("cache-control", "no-store");
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const token = (bearer && /^[a-f0-9]{64}$/i.test(bearer) ? bearer : "") || parseCookies(req).sera_ws_session || "";
  const wsUser = resolveWorkspaceSession(token);
  if (!wsUser) {
    return res.json({ authenticated: false, user: null });
  }
  res.json({
    authenticated: true,
    user: {
      uid: wsUser.uid,
      email: wsUser.email || wsUser.identifier,
      displayName: wsUser.name,
      workspaceAuth: true
    }
  });
});

app.post("/api/auth/logout", (req, res) => {
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const token = (bearer && /^[a-f0-9]{64}$/i.test(bearer) ? bearer : "") || parseCookies(req).sera_ws_session || "";
  if (token) {
    const tokenHash = hashTokenSha256(token);
    if (workspaceSessions.delete(tokenHash)) {
      saveWorkspaceSessions();
    }
  }
  clearWorkspaceSessionCookie(req, res);
  res.json({ ok: true });
});

// Subscription & Weekly bKash / Nagad Payment API (/api/subscription/*)
app.get("/api/subscription/status", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const adminActor = await resolveAdminActor(req);
  const user = await userFromRequest(req);
  const sub = getOrCreateUserSubscription(user, Boolean(adminActor));
  res.json({ subscription: sub });
});

app.post("/api/subscription/pay", express.json({ limit: "16kb" }), async (req, res) => {
  if (!verifyCookieOrigin(req)) {
    return res.status(403).json({ error: "Cross-origin request rejected." });
  }
  const user = await userFromRequest(req);
  if (!user || !user.uid || user.uid === "local-workspace") {
    return res.status(401).json({ error: "পেমেন্ট সম্পন্ন করতে আগে লগইন করুন।" });
  }

  const b = req.body && typeof req.body === "object" ? req.body : {};
  const method = String(b.method || "").trim().toLowerCase();
  if (method !== "bkash" && method !== "nagad") {
    return res.status(400).json({ error: "বিকাশ (bkash) অথবা নগদ (nagad) সিলেক্ট করুন।" });
  }

  const senderPhone = String(b.senderPhone || "").replace(/[^0-9]/g, "");
  if (!/^01[3-9]\d{8}$/.test(senderPhone)) {
    return res.status(400).json({ error: "সঠিক ১১ সংখ্যার মোবাইল নম্বর দিন (যেমন: 017XXXXXXXX)।" });
  }

  const trxId = String(b.trxId || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{6,24}$/.test(trxId)) {
    return res.status(400).json({ error: "সঠিক Transaction ID (কমপক্ষে ৬ অক্ষরের TrxID) দিন।" });
  }

  if (subscriptionStore.usedTrxIds.includes(trxId)) {
    return res.status(409).json({ error: "এই Transaction ID আগেই ব্যবহার করা হয়েছে। নতুন TrxID দিন।" });
  }

  const plan = getSubscriptionPlanConfig();
  const amount = Math.floor(Number(b.amount) || 0);
  if (!Number.isFinite(amount) || amount < plan.weeklyPrice) {
    return res.status(400).json({ error: `সর্বনিম্ন ৳${plan.weeklyPrice} (১ সপ্তাহ) পেমেন্ট করতে হবে।` });
  }

  const weeks = Math.max(1, Math.floor(amount / plan.weeklyPrice));
  const now = Date.now();
  const currentSub = getOrCreateUserSubscription(user, false);
  const acct = subscriptionStore.accounts[user.uid];
  const baseTime = Math.max(now, Number(acct.paidUntil) || 0, Number(acct.trialEndsAt) || 0);
  const newPaidUntil = baseTime + weeks * 7 * DAY_MS;

  acct.paidUntil = newPaidUntil;
  acct.lastPaymentAt = now;
  acct.updatedAt = now;
  subscriptionStore.usedTrxIds.push(trxId);

  const payment = {
    id: crypto.randomUUID(),
    uid: user.uid,
    email: String(user.email || ""),
    name: String(user.name || currentSub.name || ""),
    method,
    senderPhone,
    trxId,
    amount,
    weeks,
    paidUntil: newPaidUntil,
    status: "active",
    createdAt: now
  };
  subscriptionStore.payments.unshift(payment);
  if (subscriptionStore.payments.length > 500) {
    subscriptionStore.payments = subscriptionStore.payments.slice(0, 500);
  }
  saveSubscriptionStore();
  recordAdminAudit("SUBSCRIPTION_PAID", user.email || user.uid, `${method.toUpperCase()} ৳${amount} (${weeks}w) TrxID:${trxId}`);

  const updatedSub = getOrCreateUserSubscription(user, false);
  res.status(201).json({ ok: true, payment, subscription: updatedSub });
});

// Persistent Workspace Business Database API (/api/workspace/*)
function ownsWorkspaceDoc(coll, doc, uid) {
  if (!doc || typeof doc !== "object") return false;
  return coll === "onlineProducts" ? doc.ownerUid === uid : doc.uid === uid;
}

app.use("/api/workspace", async (req, res, next) => {
  if (req.method === "OPTIONS" || (req.method === "GET" && req.path === "/docs/onlineProducts" && req.query.district && req.query.mine !== "1")) {
    return next();
  }
  const subCheck = await checkUserSubscriptionGate(req);
  if (!subCheck.ok) {
    return res.status(402).json({
      error: "৭ দিনের ফ্রি ট্রায়াল শেষ হয়েছে। ব্যবহার চালিয়ে যেতে বিকাশ বা নগদে ৳২০০ পেমেন্ট করুন।",
      subscriptionRequired: true,
      subscription: subCheck.sub
    });
  }
  next();
});

app.get("/api/workspace/docs/:coll", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const coll = String(req.params.coll || "");
  if (!WORKSPACE_COLLECTIONS.has(coll)) {
    return res.status(400).json({ error: "Invalid collection." });
  }
  if (coll === "onlineProducts" && req.query.district && req.query.mine !== "1") {
    const district = String(req.query.district || "");
    const docs = (workspaceDb.onlineProducts || []).filter((d) => d.district === district);
    return res.json({ docs });
  }
  const user = await userFromRequest(req);
  if (!user || user.uid === "local-workspace") {
    return res.status(401).json({ error: "Please sign in first." });
  }
  const docs = (workspaceDb[coll] || []).filter((d) => ownsWorkspaceDoc(coll, d, user.uid));
  res.json({ docs });
});

app.post("/api/workspace/docs/:coll", express.json({ limit: "4mb" }), async (req, res) => {
  if (!verifyCookieOrigin(req)) return res.status(403).json({ error: "Cross-origin request rejected." });
  const coll = String(req.params.coll || "");
  if (!WORKSPACE_COLLECTIONS.has(coll)) return res.status(400).json({ error: "Invalid collection." });
  const user = await userFromRequest(req);
  if (!user || user.uid === "local-workspace") return res.status(401).json({ error: "Please sign in first." });

  const body = req.body && typeof req.body === "object" ? { ...req.body } : {};
  const id = typeof body.id === "string" && body.id.trim() ? body.id.trim().slice(0, 120) : crypto.randomUUID();
  delete body.id;
  if (coll === "onlineProducts") {
    body.ownerUid = user.uid;
  } else {
    body.uid = user.uid;
  }
  if (!body.createdAt) body.createdAt = new Date().toISOString();
  const record = { id, ...body };
  const list = workspaceDb[coll] || (workspaceDb[coll] = []);
  const idx = list.findIndex((d) => d.id === id && ownsWorkspaceDoc(coll, d, user.uid));
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.push(record);
  }
  saveWorkspaceDb();
  res.status(201).json({ id, doc: record });
});

app.patch("/api/workspace/docs/:coll/:id", express.json({ limit: "4mb" }), async (req, res) => {
  if (!verifyCookieOrigin(req)) return res.status(403).json({ error: "Cross-origin request rejected." });
  const coll = String(req.params.coll || "");
  const id = String(req.params.id || "");
  if (!WORKSPACE_COLLECTIONS.has(coll) || !id) return res.status(400).json({ error: "Invalid request." });
  const user = await userFromRequest(req);
  if (!user || user.uid === "local-workspace") return res.status(401).json({ error: "Please sign in first." });

  const list = workspaceDb[coll] || [];
  const idx = list.findIndex((d) => d.id === id);
  if (idx < 0 || !ownsWorkspaceDoc(coll, list[idx], user.uid)) {
    return res.status(404).json({ error: "Record not found." });
  }
  const patch = req.body && typeof req.body === "object" ? { ...req.body } : {};
  delete patch.id;
  delete patch.uid;
  delete patch.ownerUid;
  list[idx] = { ...list[idx], ...patch };
  saveWorkspaceDb();
  res.json({ id, doc: list[idx] });
});

app.delete("/api/workspace/docs/:coll/:id", async (req, res) => {
  if (!verifyCookieOrigin(req)) return res.status(403).json({ error: "Cross-origin request rejected." });
  const coll = String(req.params.coll || "");
  const id = String(req.params.id || "");
  if (!WORKSPACE_COLLECTIONS.has(coll) || !id) return res.status(400).json({ error: "Invalid request." });
  const user = await userFromRequest(req);
  if (!user || user.uid === "local-workspace") return res.status(401).json({ error: "Please sign in first." });

  const list = workspaceDb[coll] || [];
  const idx = list.findIndex((d) => d.id === id);
  if (idx < 0 || !ownsWorkspaceDoc(coll, list[idx], user.uid)) {
    return res.status(404).json({ error: "Record not found." });
  }
  const [removed] = list.splice(idx, 1);
  if (coll === "schoolDocuments" && removed?.blobId && UUID_RE.test(removed.blobId)) {
    const bp = blobPathForId(removed.blobId);
    if (bp && fs.existsSync(bp)) {
      try { fs.unlinkSync(bp); } catch {}
    }
    if (cloudFiles.delete(removed.blobId)) saveMetadata();
  }
  saveWorkspaceDb();
  res.json({ ok: true });
});

app.post("/api/workspace/batch", express.json({ limit: "6mb" }), async (req, res) => {
  if (!verifyCookieOrigin(req)) return res.status(403).json({ error: "Cross-origin request rejected." });
  const user = await userFromRequest(req);
  if (!user || user.uid === "local-workspace") return res.status(401).json({ error: "Please sign in first." });
  const ops = Array.isArray(req.body?.ops) ? req.body.ops : [];
  if (ops.length > 500) return res.status(400).json({ error: "Too many batch operations." });
  const touched = new Set();
  let metaDirty = false;

  for (const op of ops) {
    const coll = String(op?.coll || "");
    const id = String(op?.id || "").trim().slice(0, 120);
    if (!WORKSPACE_COLLECTIONS.has(coll) || !id) continue;
    const list = workspaceDb[coll] || (workspaceDb[coll] = []);
    const idx = list.findIndex((d) => d.id === id);
    if (op.op === "delete") {
      if (idx >= 0 && ownsWorkspaceDoc(coll, list[idx], user.uid)) {
        const [removed] = list.splice(idx, 1);
        if (coll === "schoolDocuments" && removed?.blobId && UUID_RE.test(removed.blobId)) {
          const bp = blobPathForId(removed.blobId);
          if (bp && fs.existsSync(bp)) {
            try { fs.unlinkSync(bp); } catch {}
          }
          if (cloudFiles.delete(removed.blobId)) metaDirty = true;
        }
        touched.add(coll);
      }
    } else if (op.op === "set" && op.data && typeof op.data === "object") {
      const data = { ...op.data };
      delete data.id;
      if (coll === "onlineProducts") data.ownerUid = user.uid;
      else data.uid = user.uid;
      if (idx >= 0) {
        if (ownsWorkspaceDoc(coll, list[idx], user.uid)) {
          list[idx] = { id, ...data };
          touched.add(coll);
        }
      } else {
        list.push({ id, ...data });
        touched.add(coll);
      }
    }
  }
  if (metaDirty) saveMetadata();
  saveWorkspaceDb();
  res.json({ ok: true, collections: [...touched] });
});

app.post(
  "/api/workspace/upload-doc",
  express.raw({ type: "*/*", limit: "25mb" }),
  async (req, res) => {
    if (!verifyCookieOrigin(req)) return res.status(403).json({ error: "Cross-origin request rejected." });
    const user = await userFromRequest(req);
    if (!user || user.uid === "local-workspace") return res.status(401).json({ error: "Please sign in first." });
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return res.status(400).json({ error: "Empty file." });
    }
    const name = cleanName(req.query.name || "document.docx");
    const blobId = crypto.randomUUID();
    const blobPath = blobPathForId(blobId);
    fs.writeFileSync(blobPath, body);
    const meta = {
      id: blobId,
      owner_uid: user.uid,
      name,
      mime_type: String(req.headers["content-type"] || "application/octet-stream").slice(0, 120),
      size: body.length,
      parent_id: "__school_docs__",
      created_at: Date.now()
    };
    cloudFiles.set(blobId, meta);
    saveMetadata();
    res.status(201).json({
      blobId,
      storagePath: `workspaceDocs/${user.uid}/${blobId}_${name}`,
      fileUrl: `/api/cloud/download/${blobId}`
    });
  }
);

// Public site settings read-only endpoint (no secrets)
app.get("/api/site-config", (_req, res) => {
  res.setHeader("cache-control", "no-store");
  res.json({
    settings: adminStore.settings
  });
});

// Admin Panel API endpoints
app.get("/api/admin/status", async (req, res) => {
  res.setHeader("cache-control", "no-store");
  const auth = await resolveAdminActor(req);
  const envPasscodeConfigured = Boolean(String(process.env.ADMIN_PASSCODE || ""));
  res.json({
    authenticated: Boolean(auth),
    mode: auth ? auth.mode : null,
    actor: auth ? auth.actor : "",
    needsSetup: !isPasscodeConfigured(),
    envPasscodeConfigured,
    firebaseConfigured: Boolean(getFirebaseConfig().apiKey),
    configuredAdminEmail: getConfiguredAdminEmail()
  });
});

app.post("/api/admin/setup", express.json({ limit: "16kb" }), (req, res) => {
  if (!checkAdminRateLimit(req)) {
    return res.status(429).json({ error: "Too many attempts. Please wait a few minutes." });
  }
  if (isPasscodeConfigured()) {
    return res.status(409).json({ error: "Admin passcode is already configured." });
  }
  const passcode = typeof req.body?.passcode === "string" ? req.body.passcode : "";
  if (passcode.length < 6 || passcode.length > 128) {
    return res.status(400).json({ error: "Passcode must be between 6 and 128 characters." });
  }
  const salt = crypto.randomBytes(16).toString("hex");
  adminStore.passcodeSalt = salt;
  adminStore.passcodeHash = hashPasscode(passcode, salt);
  const token = crypto.randomBytes(32).toString("hex");
  const actor = getConfiguredAdminEmail() || "admin";
  adminSessions.set(token, {
    actor,
    createdAt: Date.now(),
    expiresAt: Date.now() + ADMIN_SESSION_TTL_MS
  });
  clearAdminRateLimit(req);
  recordAdminAudit("ADMIN_SETUP", actor, "Configured initial admin passcode");
  res.status(201).json({ ok: true, token, actor });
});

app.post("/api/admin/login", express.json({ limit: "16kb" }), (req, res) => {
  if (!checkAdminRateLimit(req)) {
    return res.status(429).json({ error: "Too many login attempts. Please wait a few minutes." });
  }
  if (!isPasscodeConfigured()) {
    return res.status(400).json({ error: "Admin passcode has not been set up yet." });
  }
  const passcode = typeof req.body?.passcode === "string" ? req.body.passcode : "";
  if (!verifyPasscodeMatch(passcode)) {
    return res.status(401).json({ error: "Invalid admin passcode." });
  }
  const token = crypto.randomBytes(32).toString("hex");
  const actor = getConfiguredAdminEmail() || "admin";
  adminSessions.set(token, {
    actor,
    createdAt: Date.now(),
    expiresAt: Date.now() + ADMIN_SESSION_TTL_MS
  });
  clearAdminRateLimit(req);
  recordAdminAudit("ADMIN_LOGIN", actor, "Signed in via admin passcode");
  res.json({ ok: true, token, actor });
});

app.post("/api/admin/logout", async (req, res) => {
  const auth = await resolveAdminActor(req);
  if (auth && auth.token) {
    adminSessions.delete(auth.token);
  }
  res.json({ ok: true });
});

async function requireAdminMiddleware(req, res, next) {
  const auth = await resolveAdminActor(req);
  if (!auth) {
    return res.status(403).json({ error: "Admin authentication required." });
  }
  req.adminAuth = auth;
  next();
}

app.get("/api/admin/overview", requireAdminMiddleware, (_req, res) => {
  res.setHeader("cache-control", "no-store");
  const filesList = [...cloudFiles.values()];
  const foldersList = [...cloudFolders.values()];
  const sharesList = [...cloudShares.values()].filter((s) => s.expires_at > Date.now());
  const byUser = new Map();
  for (const f of filesList) {
    const entry = byUser.get(f.owner_uid) || {
      owner_uid: f.owner_uid,
      files: 0,
      bytes: 0,
      last_upload: 0
    };
    entry.files += 1;
    entry.bytes += f.size || 0;
    entry.last_upload = Math.max(entry.last_upload, f.created_at || 0);
    byUser.set(f.owner_uid, entry);
  }
  const files = filesList
    .slice()
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
    .slice(0, 100)
    .map((f) => ({
      id: f.id,
      name: f.name,
      mime_type: f.mime_type,
      size: f.size,
      owner_uid: f.owner_uid,
      created_at: f.created_at,
      shares: sharesList.filter((s) => s.file_id === f.id).length
    }));
  const shares = sharesList
    .slice()
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
    .slice(0, 50)
    .map((s) => ({
      token: s.token,
      fileId: s.file_id,
      fileName: cloudFiles.get(s.file_id)?.name || "Unknown",
      owner_uid: s.owner_uid,
      expiresAt: s.expires_at
    }));

  res.json({
    settings: adminStore.settings,
    system: {
      geminiConfigured: Boolean((process.env.GEMINI_API_KEY || "").trim()),
      firebaseConfigured: Boolean(getFirebaseConfig().apiKey),
      envPasscodeConfigured: Boolean(String(process.env.ADMIN_PASSCODE || "")),
      uptimeSeconds: Math.floor(process.uptime())
    },
    subscriptions: (() => {
      const now = Date.now();
      const accts = Object.values(subscriptionStore.accounts || {});
      const activePaidCount = accts.filter((a) => (Number(a.paidUntil) || 0) > now).length;
      const activeTrialCount = accts.filter((a) => (Number(a.paidUntil) || 0) <= now && (Number(a.trialEndsAt) || 0) > now).length;
      const expiredCount = accts.filter((a) => Math.max(Number(a.paidUntil) || 0, Number(a.trialEndsAt) || 0) <= now).length;
      const totalRevenue = subscriptionStore.payments
        .filter((p) => p.status !== "revoked")
        .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
      return {
        accountsCount: accts.length,
        activePaidCount,
        activeTrialCount,
        expiredCount,
        totalRevenue,
        payments: subscriptionStore.payments.slice(0, 60),
        accounts: accts.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 60)
      };
    })(),
    cloud: {
      totalFiles: filesList.length,
      totalFolders: foldersList.length,
      usedBytes: getTotalUsedBytes(),
      quotaBytes: TOTAL_QUOTA,
      activeShares: sharesList.length,
      users: [...byUser.values()].sort((a, b) => b.bytes - a.bytes),
      files,
      shares
    },
    auditLogs: adminStore.auditLogs.slice(0, 40)
  });
});

app.put("/api/admin/settings", requireAdminMiddleware, express.json({ limit: "32kb" }), (req, res) => {
  const b = req.body && typeof req.body === "object" ? req.body : {};
  const tone = ["info", "warning", "success"].includes(b.noticeTone) ? b.noticeTone : adminStore.settings.noticeTone;
  adminStore.settings = {
    noticeEnabled: Boolean(b.noticeEnabled),
    noticeText: String(b.noticeText || "").trim().slice(0, 300),
    noticeTone: tone,
    maintenanceEnabled: Boolean(b.maintenanceEnabled),
    maintenanceMessage: String(b.maintenanceMessage || "").trim().slice(0, 300),
    enableCloudUploads: b.enableCloudUploads !== undefined ? Boolean(b.enableCloudUploads) : adminStore.settings.enableCloudUploads,
    enableAiAgents: b.enableAiAgents !== undefined ? Boolean(b.enableAiAgents) : adminStore.settings.enableAiAgents,
    enableOnlineCatalog: b.enableOnlineCatalog !== undefined ? Boolean(b.enableOnlineCatalog) : adminStore.settings.enableOnlineCatalog,
    supportPhone: String(b.supportPhone || "").trim().slice(0, 40),
    supportEmail: String(b.supportEmail || "").trim().slice(0, 120),
    subscriptionEnabled: b.subscriptionEnabled !== undefined ? Boolean(b.subscriptionEnabled) : adminStore.settings.subscriptionEnabled,
    subscriptionTrialDays: b.subscriptionTrialDays !== undefined ? Math.max(1, Math.min(30, Number(b.subscriptionTrialDays) || 7)) : adminStore.settings.subscriptionTrialDays,
    subscriptionWeeklyPrice: b.subscriptionWeeklyPrice !== undefined ? Math.max(1, Math.min(50000, Number(b.subscriptionWeeklyPrice) || 200)) : adminStore.settings.subscriptionWeeklyPrice,
    subscriptionBkashNumber: b.subscriptionBkashNumber !== undefined ? String(b.subscriptionBkashNumber || "").replace(/[^0-9+]/g, "").slice(0, 20) : adminStore.settings.subscriptionBkashNumber,
    subscriptionBkashType: ["Personal", "Merchant", "Agent"].includes(b.subscriptionBkashType) ? b.subscriptionBkashType : adminStore.settings.subscriptionBkashType,
    subscriptionNagadNumber: b.subscriptionNagadNumber !== undefined ? String(b.subscriptionNagadNumber || "").replace(/[^0-9+]/g, "").slice(0, 20) : adminStore.settings.subscriptionNagadNumber,
    subscriptionNagadType: ["Personal", "Merchant", "Agent"].includes(b.subscriptionNagadType) ? b.subscriptionNagadType : adminStore.settings.subscriptionNagadType
  };
  recordAdminAudit("UPDATE_SITE_SETTINGS", req.adminAuth.actor, "Updated site controls & subscription settings");
  res.json({ ok: true, settings: adminStore.settings });
});

app.post("/api/admin/subscription/grant", requireAdminMiddleware, express.json({ limit: "16kb" }), (req, res) => {
  const b = req.body && typeof req.body === "object" ? req.body : {};
  const uid = String(b.uid || "").trim().slice(0, 128);
  const days = Math.max(1, Math.min(365, Math.floor(Number(b.days) || 7)));
  if (!uid) return res.status(400).json({ error: "User ID required." });
  const now = Date.now();
  const plan = getSubscriptionPlanConfig();
  let acct = subscriptionStore.accounts[uid];
  if (!acct) {
    acct = {
      uid,
      email: "",
      name: "",
      trialStartedAt: now,
      trialEndsAt: now + plan.trialDays * DAY_MS,
      paidUntil: 0,
      lastPaymentAt: 0,
      updatedAt: now
    };
    subscriptionStore.accounts[uid] = acct;
  }
  const base = Math.max(now, Number(acct.paidUntil) || 0, Number(acct.trialEndsAt) || 0);
  acct.paidUntil = base + days * DAY_MS;
  acct.updatedAt = now;
  saveSubscriptionStore();
  recordAdminAudit("SUBSCRIPTION_GRANT", req.adminAuth.actor, `Granted +${days} days to ${uid}`);
  res.json({ ok: true, account: acct });
});

app.post("/api/admin/subscription/revoke", requireAdminMiddleware, express.json({ limit: "16kb" }), (req, res) => {
  const paymentId = String(req.body?.paymentId || "").trim();
  const payment = subscriptionStore.payments.find((p) => p.id === paymentId);
  if (!payment) return res.status(404).json({ error: "Payment record not found." });
  payment.status = "revoked";
  const acct = subscriptionStore.accounts[payment.uid];
  if (acct) {
    const deductMs = (Number(payment.weeks) || 1) * 7 * DAY_MS;
    acct.paidUntil = Math.max(0, (Number(acct.paidUntil) || 0) - deductMs);
    if (acct.paidUntil <= Date.now()) acct.paidUntil = 0;
    acct.updatedAt = Date.now();
  }
  saveSubscriptionStore();
  recordAdminAudit("SUBSCRIPTION_REVOKE", req.adminAuth.actor, `Revoked payment ${payment.trxId} (${payment.uid})`);
  res.json({ ok: true });
});

app.post("/api/admin/change-passcode", requireAdminMiddleware, express.json({ limit: "16kb" }), (req, res) => {
  if (String(process.env.ADMIN_PASSCODE || "")) {
    return res.status(400).json({ error: "Passcode is managed by the ADMIN_PASSCODE environment secret." });
  }
  const nextPass = typeof req.body?.newPasscode === "string" ? req.body.newPasscode : "";
  if (nextPass.length < 6 || nextPass.length > 128) {
    return res.status(400).json({ error: "New passcode must be between 6 and 128 characters." });
  }
  const salt = crypto.randomBytes(16).toString("hex");
  adminStore.passcodeSalt = salt;
  adminStore.passcodeHash = hashPasscode(nextPass, salt);
  recordAdminAudit("CHANGE_PASSCODE", req.adminAuth.actor, "Updated admin passcode");
  res.json({ ok: true });
});

app.delete("/api/admin/cloud/files/:id", requireAdminMiddleware, (req, res) => {
  const id = String(req.params.id || "");
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Invalid file ID." });
  }
  const file = cloudFiles.get(id);
  if (!file) {
    return res.status(404).json({ error: "File not found." });
  }
  deleteFileRecord(file);
  saveMetadata();
  recordAdminAudit("DELETE_CLOUD_FILE", req.adminAuth.actor, `Deleted file: ${file.name}`);
  res.json({ ok: true });
});

app.delete("/api/admin/cloud/shares/:token", requireAdminMiddleware, (req, res) => {
  const token = String(req.params.token || "");
  if (!cloudShares.has(token)) {
    return res.status(404).json({ error: "Share link not found." });
  }
  cloudShares.delete(token);
  saveMetadata();
  recordAdminAudit("REVOKE_SHARE_LINK", req.adminAuth.actor, "Revoked public share link");
  res.json({ ok: true });
});

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectProjectFiles(rootDir) {
  const files = [];
  const skipNames = new Set(["node_modules", ".cloud-storage", ".git", "dist", ".DS_Store", "Thumbs.db", "tmp_test.js"]);
  const basePrefix = path.resolve(rootDir) + path.sep;

  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (skipNames.has(entry.name)) continue;
      if ((entry.name === ".env" || entry.name.startsWith(".env.")) && entry.name !== ".env.example") continue;
      if (entry.name.endsWith(".log")) continue;
      const fullPath = path.resolve(currentDir, entry.name);
      if (!fullPath.startsWith(basePrefix)) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        files.push({ fullPath, relPath });
      }
    }
  }
  walk(rootDir, "");
  return files;
}

function buildProjectZipBuffer(rootDir) {
  const entries = collectProjectFiles(rootDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const item of entries) {
    const raw = fs.readFileSync(item.fullPath);
    const compressed = zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(item.relPath, "utf8");
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

app.get("/api/admin/export-zip", requireAdminMiddleware, (req, res) => {
  try {
    const zipBuffer = buildProjectZipBuffer(__dirname);
    recordAdminAudit("EXPORT_PROJECT_ZIP", req.adminAuth.actor, "Downloaded complete project ZIP archive");
    res.setHeader("content-type", "application/zip");
    res.setHeader("content-disposition", 'attachment; filename="sera-business-hub-complete.zip"');
    res.setHeader("cache-control", "no-store");
    return res.send(zipBuffer);
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Failed to generate project ZIP." });
  }
});

// Block direct HTTP access to server/config/storage internal files
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (
    p === "/server.js" ||
    p === "/package.json" ||
    p === "/package-lock.json" ||
    p === "/bun.lock" ||
    p === "/metadata.json" ||
    p === "/firebase-applet-config.json" ||
    p === "/firebase-blueprint.json" ||
    p === "/firestore.rules" ||
    p === "/eslint.config.mjs" ||
    p === "/security_spec.md" ||
    p.startsWith("/.git") ||
    p.startsWith("/.env") ||
    p.startsWith("/.cloud-storage") ||
    p.startsWith("/functions") ||
    p.startsWith("/migrations") ||
    p.startsWith("/node_modules")
  ) {
    return res.status(404).end();
  }
  next();
});

app.use(express.static(__dirname));

app.use((err, req, res, _next) => {
  console.error("Unhandled server error:", err?.message || err);
  if (req.path.startsWith("/api/")) {
    return res.status(err?.status || 500).json({ error: err?.message || "Internal server error." });
  }
  return res.status(err?.status || 500).send("Server error");
});

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
});
