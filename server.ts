import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { createClient } from "@supabase/supabase-js";
import { TIER_CONFIG } from "./src/lib/tier_config.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

const VALID_PAID_TIERS = ["core", "flux", "unlocked"] as const;
type PaidTier = typeof VALID_PAID_TIERS[number];

const DODO_CHECKOUT_URLS: Record<PaidTier, Record<"IN" | "US" | "GLOBAL", string>> = {
  core: {
    IN: "https://checkout.dodopayments.com/buy/id_core_in",
    US: "https://checkout.dodopayments.com/buy/id_core_us",
    GLOBAL: "https://checkout.dodopayments.com/buy/id_core_global",
  },
  flux: {
    IN: "https://checkout.dodopayments.com/buy/id_flux_in",
    US: "https://checkout.dodopayments.com/buy/id_flux_us",
    GLOBAL: "https://checkout.dodopayments.com/buy/id_flux_global",
  },
  unlocked: {
    IN: "https://checkout.dodopayments.com/buy/id_unlocked_in",
    US: "https://checkout.dodopayments.com/buy/id_unlocked_us",
    GLOBAL: "https://checkout.dodopayments.com/buy/id_unlocked_global",
  },
};

function normalizePaidTier(tier: unknown): PaidTier | null {
  const normalized = String(tier || "").toLowerCase().trim();
  return VALID_PAID_TIERS.includes(normalized as PaidTier) ? normalized as PaidTier : null;
}

function extractRequestCountry(req: express.Request): string {
  const headerValue = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
  return String(
    headerValue(req.headers["cf-ipcountry"]) ||
    headerValue(req.headers["x-vercel-ip-country"]) ||
    req.body?.country ||
    req.body?.country_code ||
    "GLOBAL"
  ).toUpperCase().trim();
}

function getCheckoutRegion(country: string): "IN" | "US" | "GLOBAL" {
  if (country === "IN") return "IN";
  if (country === "US") return "US";
  return "GLOBAL";
}

function getWebhookObject(payload: any): any {
  return payload?.data?.object || payload?.data || payload?.subscription || payload?.payment || payload || {};
}

function getWebhookMetadata(payload: any): Record<string, any> {
  const object = getWebhookObject(payload);
  return object?.metadata || payload?.metadata || payload?.data?.metadata || {};
}

function isSuccessfulDodoSubscriptionEvent(payload: any): boolean {
  const eventType = String(payload?.type || payload?.event || payload?.event_type || "").toLowerCase();
  const object = getWebhookObject(payload);
  const status = String(object?.status || payload?.status || "").toLowerCase();
  const successfulEvents = new Set([
    "subscription.active",
    "subscription.renewed",
    "subscription.activated",
    "payment.succeeded",
    "payment.success",
    "checkout.session.completed",
  ]);

  return successfulEvents.has(eventType) || ["succeeded", "success", "active", "paid"].includes(status);
}

async function runMothAlertSweeper() {
  const supabase = getSupabaseServerClient();
  if (!supabase) return;

  const nowIso = new Date().toISOString();
  const { data: alerts, error } = await supabase
    .from("moth_scheduled_alerts")
    .select("*")
    .eq("status", "pending")
    .lte("trigger_at", nowIso)
    .limit(25);

  if (error) {
    console.error("⚠️ Moth alert sweeper failed to fetch pending alerts:", error);
    return;
  }

  for (const alert of alerts || []) {
    const user_id = alert.user_id ? getSafeUUID(alert.user_id) : null;
    const message = alert.pre_generated_message || `Heads up — ${alert.event_context}`;

    if (!user_id) {
      await supabase
        .from("moth_scheduled_alerts")
        .update({ status: "sent" })
        .eq("id", alert.id);
      continue;
    }

    try {
      await supabase
        .from("messages")
        .insert([{
          user_id,
          role: "assistant",
          content: message,
          created_at: new Date().toISOString(),
        }]);

      const { data: sessionData } = await supabase
        .from("heist_sessions")
        .select("chat_history, session_id")
        .eq("user_id", user_id)
        .maybeSingle();

      const updatedHistory = Array.isArray(sessionData?.chat_history) ? [...sessionData.chat_history] : [];
      updatedHistory.push({
        id: `moth_alert_${alert.id}`,
        role: "assistant",
        content: message,
        timestamp: new Date().toISOString(),
        notification_title: alert.notification_title || "Moth reminder",
        event_context: alert.event_context,
        original_event_time: alert.original_event_time,
      });

      await supabase
        .from("heist_sessions")
        .upsert({
          session_id: sessionData?.session_id || getSafeUUID(`heist-session-${user_id}`),
          user_id,
          chat_history: updatedHistory,
          updated_at: new Date().toISOString(),
        });

      if (sessionStore[user_id]) {
        sessionStore[user_id].messages.push({
          id: `moth_alert_${alert.id}`,
          role: "assistant",
          content: message,
          timestamp: new Date().toISOString(),
        });
        sessionStore[user_id].message_count = sessionStore[user_id].messages.length;
      }

      await supabase
        .from("moth_scheduled_alerts")
        .update({ status: "sent" })
        .eq("id", alert.id);

      console.log(`[Moth Alert Sweeper] Sent scheduled alert ${alert.id} for user ${user_id}.`);
    } catch (sweeperError) {
      console.error(`[Moth Alert Sweeper] Failed to process alert ${alert.id}:`, sweeperError);
    }
  }
}

app.use(express.json({ limit: "15mb" }));

// Pseudo-UUID deterministic translations to map custom sandbox identifiers safely to standard UUID formatting
function getSafeUUID(rawId: string): string {
  const clean = (rawId || "").slice(0, 100).trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)) {
    return clean;
  }
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = clean.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hex = Math.abs(hash).toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex.substring(0, 12)}`;
}

// -------------------------------------------------------------
// Supabase Server Client lazy-initialization (Safe guard)
// -------------------------------------------------------------
let supabaseServerClient: any = null;

function getSupabaseServerClient() {
  if (!supabaseServerClient) {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
    if (url && key) {
      supabaseServerClient = createClient(url, key);
      console.log("✅ Supabase Server Client successfully initialized.");
    } else {
      console.warn("⚠️ Supabase Credentials missing! Cannot execute database state actions.");
    }
  }
  return supabaseServerClient;
}

// -------------------------------------------------------------
// In-Memory Session states
// -------------------------------------------------------------
interface InSessionState {
  user_id: string;
  message_count: number;
  requires_paywall: boolean;
  detected_vibe: string;
  physical_traits: {
    skin_color: string;
    skin_undertone: string;
    hair_type: string;
    hair_color: string;
    bone_structure?: string;
  };
  onboarding_step: number; // 0 to 10
  messages: { id: string; role: "user" | "assistant"; content: string; timestamp: string }[];
  is_unlocked: boolean;
}

const sessionStore: Record<string, InSessionState> = {};


// -------------------------------------------------------------
// Supermemory RAG implementation
// -------------------------------------------------------------
async function querySupermemory(q: string, userId: string): Promise<string> {
  const supermemoryKey = process.env.SUPERMEMORY_API_KEY;
  if (!supermemoryKey) {
    // Elegant system backup context containing luxury styling rules (Moth's knowledge pool)
    return `
      Styling context from HEIST Theory:
      - Deep slate, rich gray, charcoal, and dark teal complements cool undertones flawlessly.
      - Baggy/oversized silhouettes look spectacular aligned with cropped, fitted elements to maintain height and crisp posture.
      - Contrast and proportion balancing (60/40 rule) provides effortless streetwear and Old Money styles. Keep accessories minimal yet high-concept.
    `;
  }

  try {
    const url = "https://api.supermemory.ai/v4/profile";
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-supermemory-api-key": supermemoryKey,
      },
      body: JSON.stringify({
        containerTag: `user_${userId}`,
        q: q,
      }),
    });

    if (response.ok) {
      const data = await response.json();
      const staticProfile = data.profile?.static?.join("\n") || "";
      const dynamicProfile = data.profile?.dynamic?.join("\n") || "";
      const searchMemories = data.searchResults?.results?.map((r: any) => r.memory).join("\n") || "";

      return `
        User Supermemory static facts: 
        ${staticProfile}
        
        Recent context: 
        ${dynamicProfile}
        
        Relevant memories: 
        ${searchMemories}
      `;
    }
  } catch (error) {
    console.error("Supermemory query failed:", error);
  }
  return "";
}

async function addToSupermemory(content: string, userId: string): Promise<boolean> {
  const supermemoryKey = process.env.SUPERMEMORY_API_KEY;
  if (!supermemoryKey) return false;

  try {
    const url = "https://api.supermemory.ai/v3/documents";
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-supermemory-api-key": supermemoryKey,
      },
      body: JSON.stringify({
        content,
        containerTag: `user_${userId}`,
      }),
    });
    return response.ok;
  } catch (error) {
    console.error("Supermemory write failed:", error);
  }
  return false;
}

// Helper to determine if input contains life rambling / venting
function isVentingOrYapping(text: string): boolean {
  const lowercase = text.toLowerCase();
  const yappingPhrases = [
    "ex", "boyfriend", "girlfriend", "breakup", "break up", "relationship",
    "vent", "angry", "sad", "unhappy", "depressed", "situationship", "toxic",
    "boss", "work", "hate my", "whining", "job", "stress", "grind", "fatigued"
  ];
  return yappingPhrases.some((phrase) => lowercase.includes(phrase));
}

// -------------------------------------------------------------
// API Endpoints
// -------------------------------------------------------------

app.get("/api/health", (req, res) => {
  res.json({ status: "alive" });
});

// Serve Supabase configuration from environment variables at runtime to the client application
app.get("/api/supabase-config", (req, res) => {
  res.json({
    url: process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "",
    key: process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || "",
  });
});

// Diagnostic API status checks
app.get("/api/config-status", (req, res) => {
  res.json({
    superrag_configured: !!process.env.SUPERMEMORY_API_KEY,
    groq_configured: !!process.env.GROQ_API_KEY,
    gemini_configured: !!process.env.GEMINI_API_KEY
  });
});

// Additional Sync & Admin Routes for Development
app.post("/api/chat/batch-sync", (req, res) => {
  const { user_id: raw_user_id, messages } = req.body;
  if (!raw_user_id) {
    return res.status(400).json({ error: "Missing user_id parameter." });
  }
  const user_id = getSafeUUID(raw_user_id);

  if (!sessionStore[user_id]) {
    sessionStore[user_id] = {
      user_id,
      message_count: 0,
      requires_paywall: false,
      detected_vibe: "COOL",
      physical_traits: {
        skin_color: "Not scanned",
        skin_undertone: "Not scanned",
        hair_type: "Not scanned",
        hair_color: "Not scanned",
        bone_structure: "Not scanned",
      },
      onboarding_step: 0,
      messages: [],
      is_unlocked: false,
    };
  }

  const session = sessionStore[user_id];
  const existingIds = new Set(session.messages.map(m => m.id));
  let synced = 0;

  for (const msg of (messages || [])) {
    if (!existingIds.has(msg.id)) {
      session.messages.push({
        id: msg.id,
        role: msg.role === "moth" || msg.role === "tokyo" ? "assistant" : msg.role,
        content: msg.content,
        timestamp: msg.timestamp || new Date().toISOString()
      });
      synced++;
    }
  }
  session.message_count = session.messages.length;
  console.log(`[Batch Sync Express] Synced ${synced} messages for user ${user_id}. Total messages: ${session.message_count}`);
  return res.json({ status: "ok", synced });
});

app.get("/api/chat/history/:user_id", async (req, res) => {
  const { user_id: raw_user_id } = req.params;
  const before_timestamp = req.query.before_timestamp as string | undefined;
  const limitQuery = req.query.limit as string | undefined;
  const limitVal = limitQuery ? parseInt(limitQuery, 10) : 20;

  if (!raw_user_id) {
    return res.status(400).json({ error: "Missing user_id parameter in path." });
  }
  const user_id = getSafeUUID(raw_user_id);

  const supabase = getSupabaseServerClient();
  if (!supabase) {
    console.warn(`[Get Chat History] Supabase client is missing. Cannot fetch database messages for user: ${user_id}`);
    return res.json({ messages: [], has_more: false });
  }

  try {
    let query = supabase
      .from("messages")
      .select("*")
      .eq("user_id", user_id)
      .order("created_at", { ascending: false })
      .limit(limitVal);

    if (before_timestamp) {
      query = query.lt("created_at", before_timestamp);
    }

    const { data: dbMessages, error } = await query;

    if (error) {
      console.error("⚠️ Failed to fetch chat history from Supabase:", error);
      return res.status(500).json({ error: "Database query failed.", details: error.message });
    }

    // Reverse resulting array to keep it in chronological order before sending
    const messages = (dbMessages || []).slice().reverse();
    const has_more = (dbMessages || []).length === limitVal;

    console.log(`[Get Chat History] Fetched ${messages.length} messages for user: ${user_id}. Has more: ${has_more}`);
    return res.json({ messages, has_more });
  } catch (error: any) {
    console.error("❌ Catastrophic error in GET chat history endpoint:", error);
    return res.status(500).json({ error: "Internal server error.", details: error.message || error });
  }
});


app.post("/api/admin/update-profile", (req, res) => {
  const { user_id: raw_user_id, plan, user_status, is_premium } = req.body;
  if (!raw_user_id) {
    return res.status(400).json({ error: "Missing user_id parameter." });
  }
  const user_id = getSafeUUID(raw_user_id);

  if (!sessionStore[user_id]) {
    sessionStore[user_id] = {
      user_id,
      message_count: 0,
      requires_paywall: false,
      detected_vibe: "COOL",
      physical_traits: {
        skin_color: "Not scanned",
        skin_undertone: "Not scanned",
        hair_type: "Not scanned",
        hair_color: "Not scanned",
        bone_structure: "Not scanned",
      },
      onboarding_step: 0,
      messages: [],
      is_unlocked: false,
    };
  }

  const session = sessionStore[user_id];
  session.is_unlocked = !!is_premium;
  session.requires_paywall = (user_status === "STATE_3_PAYWALL");
  if (user_status === "STATE_4_PREMIUM") {
    session.onboarding_step = 10;
  } else if (user_status === "STATE_1_NEW") {
    session.onboarding_step = 0;
  }

  // Also sync to Supabase database in background
  const supabase = getSupabaseServerClient();
  if (supabase && user_id) {
    supabase
      .from("profiles")
      .update({
        plan: plan || "free",
        user_status: user_status || "STATE_1_NEW",
        is_premium: !!is_premium
      })
      .eq("id", user_id)
      .then(({ error }) => {
        if (error) console.error("⚠️ Failed to sync admin update to profiles: ", error);
        else console.log(`[Admin Update Sync] Successfully updated Supabase profiles: plan=${plan}, status=${user_status}`);
      });
  }

  console.log(`[Admin Update Express] Updated user ${user_id} profile state to: ${user_status}, plan: ${plan}`);
  return res.json({
    status: "success",
    message: `Successfully updated user profile params.`,
    user_status,
    is_premium
  });
});

app.post("/api/checkout", (req, res) => {
  const { user_id: raw_user_id, target_tier } = req.body;
  const targetTier = normalizePaidTier(target_tier);

  if (!raw_user_id) {
    return res.status(400).json({ error: "Missing user_id parameter in payload." });
  }

  if (!targetTier) {
    return res.status(400).json({ error: "Invalid target_tier. Expected core, flux, or unlocked." });
  }

  const user_id = getSafeUUID(raw_user_id);
  const country = extractRequestCountry(req);
  const region = getCheckoutRegion(country);
  const checkoutUrl = DODO_CHECKOUT_URLS[targetTier][region];

  return res.json({
    checkout_url: checkoutUrl,
    user_id,
    target_tier: targetTier,
    country,
    region,
    metadata: {
      user_id,
      target_tier: targetTier,
    },
  });
});

app.post("/api/webhooks/dodo", async (req, res) => {
  const payload = req.body || {};

  if (!isSuccessfulDodoSubscriptionEvent(payload)) {
    return res.json({ status: "ignored" });
  }

  const metadata = getWebhookMetadata(payload);
  const rawUserId = metadata.user_id || metadata.userId || metadata.supabase_user_id;
  const purchasedTier = normalizePaidTier(metadata.target_tier || metadata.tier || metadata.plan || getWebhookObject(payload)?.plan || getWebhookObject(payload)?.product?.metadata?.tier || payload?.plan);

  if (!rawUserId || !purchasedTier) {
    console.warn("⚠️ Dodo webhook missing user_id or valid purchased tier metadata.", { rawUserId, purchasedTier });
    return res.status(400).json({ error: "Missing required webhook metadata." });
  }

  const user_id = getSafeUUID(rawUserId);
  const supabase = getSupabaseServerClient();

  if (!supabase) {
    return res.status(500).json({ error: "Supabase server client unavailable." });
  }

  const { error } = await supabase
    .from("profiles")
    .update({
      is_premium: true,
      plan: purchasedTier,
      user_status: "STATE_4_PREMIUM",
      monthly_groq_tokens: 0,
      message_count: 0,
    })
    .eq("id", user_id);

  if (error) {
    console.error("⚠️ Failed to process Dodo webhook profile update:", error);
    return res.status(500).json({ error: "Failed to update profile." });
  }

  if (sessionStore[user_id]) {
    sessionStore[user_id].is_unlocked = true;
    sessionStore[user_id].requires_paywall = false;
    sessionStore[user_id].message_count = 0;
    sessionStore[user_id].onboarding_step = 10;
  }

  console.log(`[Dodo Webhook] Activated ${purchasedTier} subscription for user ${user_id}.`);
  return res.json({ status: "success" });
});

app.post("/api/upgrade-premium", (req, res) => {
  const { user_id: raw_user_id, plan: requestedPlan } = req.body;
  if (!raw_user_id) {
    return res.status(400).json({ error: "Missing user_id parameter in payload." });
  }
  const user_id = getSafeUUID(raw_user_id);

  if (!sessionStore[user_id]) {
    sessionStore[user_id] = {
      user_id,
      message_count: 0,
      requires_paywall: false,
      detected_vibe: "COOL",
      physical_traits: {
        skin_color: "Not scanned",
        skin_undertone: "Not scanned",
        hair_type: "Not scanned",
        hair_color: "Not scanned",
        bone_structure: "Not scanned",
      },
      onboarding_step: 10,
      messages: [],
      is_unlocked: true,
    };
  }

  const session = sessionStore[user_id];
  session.is_unlocked = true;
  session.requires_paywall = false;
  
  const hypeMessage = "Omg you actually trusted me and unlocked Premium. I remember absolutely everything we just talked about. Let's build this master blueprint.";
  const hasHype = session.messages.some(m => m.content === hypeMessage);
  if (!hasHype) {
    session.messages.push({
      id: `msg_ai_premium_hype_${Date.now()}`,
      role: "assistant",
      content: hypeMessage,
      timestamp: new Date().toISOString()
    });
    session.message_count += 1;
  }

  // Also sync to Supabase database in background
  const supabase = getSupabaseServerClient();
  const nextPlan = requestedPlan || "core"; // Fallback to core if not provided
  if (supabase && user_id) {
    supabase
      .from("profiles")
      .update({
        user_status: "STATE_4_PREMIUM",
        is_premium: true,
        plan: nextPlan
      })
      .eq("id", user_id)
      .then(({ error }) => {
        if (error) console.error("⚠️ Failed to sync upgrade-premium to profiles: ", error);
        else console.log(`[User Plan Upgrade Sync] Successfully enabled premium status: plan=${nextPlan}`);
      });
  }

  return res.json({
    status: "success",
    user_status: "STATE_4_PREMIUM",
    is_premium: true,
    text: hypeMessage,
    reply: hypeMessage
  });
});

// Real-time Chat with Moth leveraging Groq for text & Gemini 3.5 Flash for image/multimodal
app.post("/api/moth/chat", async (req, res) => {
  const { user_id: raw_user_id, message, history, photo, is_test, is_payment_hype, plan } = req.body;
  if (!raw_user_id) {
    return res.status(400).json({ error: "Missing user_id parameter in payload." });
  }
  const user_id = getSafeUUID(raw_user_id);
  const userText = message ? String(message).trim() : "";
  const styleAnswers: Record<string, any> = {};
  
  if (!userText && !photo && !is_payment_hype) {
    return res.status(400).json({ error: "Message or photo is required." });
  }

  // -------------------------------------------------------------
  // Phase 1 & 3: Database Profiles Matching & Reset Handler
  // -------------------------------------------------------------
  const supabase = getSupabaseServerClient();
  let profile: any = null;

  if (supabase && user_id) {
    try {
      const { data, error } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user_id)
        .single();
      
      if (error || !data) {
        // Create user profile baseline row if does not exist in Supabase
        const insertData = {
          id: user_id,
          user_status: "STATE_1_NEW",
          onboarding_step: 0,
          message_count: 0,
          plan: "free",
          is_premium: false,
          monthly_groq_tokens: 0,
          daily_photo_queries: 0,
          last_photo_query_date: new Date().toISOString(),
          token_reset_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
        };
        const { data: inserted, error: insertErr } = await supabase
          .from("profiles")
          .insert([insertData])
          .select()
          .single();
        if (!insertErr && inserted) {
          profile = inserted;
        }
      } else {
        profile = data;
      }
    } catch (err) {
      console.warn("⚠️ Supabase fetching failed, loading local system profile state.");
    }
  }

  // Create baseline fallback profile object
  if (!profile) {
    profile = {
      id: user_id,
      plan: plan || "free",
      message_count: sessionStore[user_id]?.message_count || 0,
      monthly_groq_tokens: 0,
      daily_photo_queries: 0,
      last_photo_query_date: new Date().toISOString(),
      token_reset_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    };
  }

  // --- Reset logic ---
  const now = new Date();
  let needsDbUpdate = false;
  const dbUpdates: any = {};

  const tokenResetDate = profile.token_reset_date ? new Date(profile.token_reset_date) : null;
  if (!tokenResetDate || now >= tokenResetDate) {
    dbUpdates.monthly_groq_tokens = 0;
    dbUpdates.token_reset_date = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    needsDbUpdate = true;
    profile.monthly_groq_tokens = 0;
    profile.token_reset_date = dbUpdates.token_reset_date;
    console.log(`[MONETIZATION RESET] Resetting monthly_groq_tokens for user ${user_id}`);
  }

  const lastPhotoQueryDate = profile.last_photo_query_date ? new Date(profile.last_photo_query_date) : null;
  const isDifferentDay = !lastPhotoQueryDate || 
    now.getUTCFullYear() !== lastPhotoQueryDate.getUTCFullYear() || 
    now.getUTCMonth() !== lastPhotoQueryDate.getUTCMonth() || 
    now.getUTCDate() !== lastPhotoQueryDate.getUTCDate();

  if (isDifferentDay) {
    dbUpdates.daily_photo_queries = 0;
    dbUpdates.last_photo_query_date = now.toISOString();
    needsDbUpdate = true;
    profile.daily_photo_queries = 0;
    profile.last_photo_query_date = dbUpdates.last_photo_query_date;
    console.log(`[MONETIZATION RESET] Resetting daily_photo_queries for user ${user_id}`);
  }

  if (needsDbUpdate && supabase && user_id) {
    await supabase
      .from("profiles")
      .update(dbUpdates)
      .eq("id", user_id);
  }

  // Resolve plan limits
  const activePlanRaw = profile.plan || plan || "free";
  const normalizedPlan = String(activePlanRaw).toLowerCase().trim();
  const currentPlan = TIER_CONFIG[normalizedPlan] ? normalizedPlan : "free";
  const limits = TIER_CONFIG[currentPlan];

  // --- 1. Total Message Gate (Free tier capped at 10 total messages) ---
  const cachedMessagesCount = Math.max(
    Number(profile.message_count || 0),
    Number(sessionStore[user_id]?.message_count || 0)
  );
  if (currentPlan === "free" && cachedMessagesCount >= 10) {
    console.log(`🚨 [PAYWALL BLOCKED] Free user ${user_id} capped: messages=${cachedMessagesCount}`);
    return res.status(403).json({
      error: "FREE_LIMIT_REACHED",
      message: "You have used all 10 free trial messages! Please upgrade to a premium plan to continue."
    });
  }

  // --- 2. Photo Gate ---
  if (photo) {
    if (profile.daily_photo_queries >= limits.photoQueryLimit) {
      console.log(`🚨 [PAYWALL BLOCKED] Daily photo styling limit reached for user ${user_id}.`);
      return res.status(403).json({
        error: "PHOTO_LIMIT_REACHED",
        message: "You've used all your daily photo styling requests!"
      });
    }
  }

  // --- 3. Token Gate ---
  if (limits.groqTokenLimit !== Infinity && profile.monthly_groq_tokens >= limits.groqTokenLimit) {
    console.log(`🚨 [PAYWALL BLOCKED] Monthly AI allowance reached for user ${user_id}.`);
    return res.status(403).json({
      error: "TOKEN_LIMIT_REACHED",
      message: "Monthly AI allowance reached!"
    });
  }

  try {
    const user_timezone = req.body.user_timezone || req.headers["x-user-timezone"] || "Asia/Kolkata";
    const current_time_iso = req.body.current_time_iso || new Date().toISOString();

    // Call Python engine
    const pythonResponse = await fetch("http://127.0.0.1:8000/api/internal/moth/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        user_id: user_id,
        message: userText,
        history: history || [],
        image_data: photo || null,
        user_timezone: user_timezone,
        current_time_iso: current_time_iso
      })
    });

    if (!pythonResponse.ok) {
      const errorText = await pythonResponse.text();
      console.error(`[Proxy error] Python backend status ${pythonResponse.status}: ${errorText}`);
      return res.status(500).json({ error: "PYTHON_ENGINE_ERROR", message: "Sorry bestie, my engine had a small hiccup. Shall we try again?" });
    }

    const pythonData: any = await pythonResponse.json();
    const assistantReply = pythonData.reply || pythonData.text || "";

    // Calculate estimated tokens for the interaction
    const calculatedTokens = Math.ceil((userText.length + assistantReply.length + (photo ? 1000 : 0)) / 4) + 1500;
    const updatedTokens = (profile.monthly_groq_tokens || 0) + calculatedTokens;
    const updatedPhotoQueries = (profile.daily_photo_queries || 0) + (photo ? 1 : 0);
    const updatedMessageCount = (profile.message_count || 0) + 1;

    // Await saving to heist_sessions and messages tables in Supabase
    if (supabase && user_id) {
      // 1. Save assistant message to messages table
      await supabase
        .from("messages")
        .insert([
          {
            user_id: user_id,
            role: "assistant",
            content: assistantReply,
            created_at: new Date().toISOString()
          }
        ]);

      // 2. Fetch current heist_sessions to get chat history
      const { data: sessionData } = await supabase
        .from("heist_sessions")
        .select("chat_history, session_id")
        .eq("user_id", user_id)
        .maybeSingle();

      let updatedHistory = [];
      if (sessionData && Array.isArray(sessionData.chat_history)) {
        updatedHistory = [...sessionData.chat_history];
      } else {
        // Fallback to history array passed in body
        updatedHistory = (history || []).map((m: any) => ({
          role: m.role,
          content: m.content,
          timestamp: m.timestamp || new Date().toISOString()
        }));
      }

      // Check if last message is already userText to avoid duplicating user message in the session history if it exists
      const lastMsg = updatedHistory[updatedHistory.length - 1];
      if (!lastMsg || lastMsg.content !== userText) {
        updatedHistory.push({
          role: "user",
          content: userText,
          timestamp: new Date().toISOString(),
          id: `msg_user_${Date.now()}`
        });
      }

      // Append assistant message
      updatedHistory.push({
        role: "assistant",
        content: assistantReply,
        timestamp: new Date().toISOString(),
        id: `msg_ai_${Date.now()}`
      });

      const sessionId = sessionData?.session_id || getSafeUUID(`heist-session-${user_id}`);

      await supabase
        .from("heist_sessions")
        .upsert({
          session_id: sessionId,
          user_id: user_id,
          chat_history: updatedHistory,
          updated_at: new Date().toISOString()
        });

      // 3. Update profile's consumption counters
      await supabase
        .from("profiles")
        .update({
          monthly_groq_tokens: updatedTokens,
          daily_photo_queries: updatedPhotoQueries,
          message_count: updatedMessageCount
        })
        .eq("id", user_id);
    }

    // Update Node's memory session store if exists
    if (sessionStore[user_id]) {
      sessionStore[user_id].message_count = updatedMessageCount;
      sessionStore[user_id].messages.push({
        id: `msg_user_${Date.now()}`,
        role: "user",
        content: userText,
        timestamp: new Date().toISOString()
      });
      sessionStore[user_id].messages.push({
        id: `msg_ai_${Date.now()}`,
        role: "assistant",
        content: assistantReply,
        timestamp: new Date().toISOString()
      });
    }

    // Return the final JSON to the React frontend
    return res.json({
      ...pythonData,
      text: assistantReply,
      text_response: assistantReply
    });

  } catch (err: any) {
    console.error("Moth Proxy Error:", err);
    return res.status(500).json({
      error: "Gateway Proxy Error",
      message: "Sorry bestie, my engine had a small hiccup. Shall we try again?",
      details: String(err?.message || err)
    });
  }
});

// Configure Vite on development & start server
async function startServer() {
  let isSweepingMothAlerts = false;
  setInterval(async () => {
    if (isSweepingMothAlerts) return;
    isSweepingMothAlerts = true;
    try {
      await runMothAlertSweeper();
    } finally {
      isSweepingMothAlerts = false;
    }
  }, 60 * 1000);

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Host ingress mapping binds to PORT and host '0.0.0.0'
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`HEIST node fullstack server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error("Error starting server:", error);
});

export default app;
