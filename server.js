
/*
 * MOOREX AI — Secure AI Gateway
 * Node.js 18+
 *
 * Chat routing:
 * 1. Groq — primary
 * 2. Gemini — automatic backup
 *
 * Features:
 * - Intelligent provider cooldowns
 * - Automatic failure detection
 * - Request timeout protection
 * - Secure API key handling
 * - Existing image generation integration
 * - Existing frontend and attachment interfaces
 *
 * API keys belong in server/.env.
 */

"use strict";

const express = require("express");
const path = require("path");
const fs = require("fs");

require("dotenv").config();

const providers = require("./morex-providers");

const app = express();

app.disable("x-powered-by");
app.disable("etag");

app.use(express.json({
  limit: "24mb",
  strict: true
}));

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? Math.floor(number)
    : fallback;
}

const PORT = positiveNumber(process.env.PORT, 8787);

const PROVIDER_TIMEOUT_MS = positiveNumber(
  process.env.AI_TIMEOUT_MS,
  12000
);

const TOTAL_TIMEOUT_MS = positiveNumber(
  process.env.AI_TOTAL_TIMEOUT_MS,
  28000
);

const QUOTA_COOLDOWN_MS = positiveNumber(
  process.env.AI_QUOTA_COOLDOWN_MS,
  1800000
);

const RATE_LIMIT_COOLDOWN_MS = positiveNumber(
  process.env.AI_RATE_LIMIT_COOLDOWN_MS,
  60000
);

const OVERLOAD_COOLDOWN_MS = positiveNumber(
  process.env.AI_OVERLOAD_COOLDOWN_MS,
  30000
);

const TIMEOUT_COOLDOWN_MS = positiveNumber(
  process.env.AI_TIMEOUT_COOLDOWN_MS,
  15000
);

// --------------------------------------------------
// PROVIDER AVAILABILITY
// --------------------------------------------------

const cooldowns = {
  Groq: 0,
  Gemini: 0
};

function isCoolingDown(provider) {
  return Date.now() < (cooldowns[provider] || 0);
}

function remainingCooldown(provider) {
  return Math.max(
    0,
    cooldowns[provider] - Date.now()
  );
}

function errorMessage(error) {
  return String(
    error?.message || error || "Unknown provider error"
  ).slice(0, 500);
}

function cooldownDuration(error) {
  const message = errorMessage(error).toLowerCase();

  const status = Number(
    error?.status || error?.statusCode || 0
  );

  if (
    /quota|resource_exhausted|daily.*limit|free.?tier.*limit/.test(message)
  ) {
    return QUOTA_COOLDOWN_MS;
  }

  if (
    status === 429 ||
    /rate.?limit|too many requests/.test(message)
  ) {
    return RATE_LIMIT_COOLDOWN_MS;
  }

  if (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /high demand|overloaded|temporarily unavailable/.test(message)
  ) {
    return OVERLOAD_COOLDOWN_MS;
  }

  if (
    /timeout|timed out|took too long|aborted/.test(message)
  ) {
    return TIMEOUT_COOLDOWN_MS;
  }

  return 0;
}

function recordFailure(provider, error) {
  const duration = cooldownDuration(error);

  if (duration > 0) {
    cooldowns[provider] = Date.now() + duration;

    console.warn(
      `[MOOREX] ${provider} cooldown activated for ${Math.ceil(duration / 1000)} seconds.`
    );
  }

  console.error(
    `[MOOREX] ${provider} failed:`,
    errorMessage(error)
  );
}

function recordSuccess(provider) {
  cooldowns[provider] = 0;

  console.log(`[MOOREX] ${provider} responded successfully.`);
}

// --------------------------------------------------
// ERROR HANDLING FOR REQUEST BODY
// --------------------------------------------------

app.use((err, _req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({
      error: "Invalid JSON request body."
    });
  }

  if (err && err.type === "entity.too.large") {
    return res.status(413).json({
      error: "Request is too large."
    });
  }

  return next(err);
});

// --------------------------------------------------
// CORS SECURITY
// --------------------------------------------------

const allowedOrigins = (
  process.env.ALLOWED_ORIGIN || ""
)
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.get("Origin");

  if (!origin) return next();

  let sameOrigin = false;

  try {
    sameOrigin =
      new URL(origin).host === req.get("host");
  } catch {
    return res.status(403).json({
      error: "Invalid origin."
    });
  }

  if (
    !sameOrigin &&
    !allowedOrigins.includes(origin)
  ) {
    return res.status(403).json({
      error: "Origin not allowed."
    });
  }

  res.setHeader(
    "Access-Control-Allow-Origin",
    origin
  );

  res.setHeader("Vary", "Origin");

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// --------------------------------------------------
// FRONTEND FILE SERVING
// --------------------------------------------------

const appRoot =
  [
    path.resolve(__dirname, ".."),
    __dirname
  ].find(directory =>
    fs.existsSync(path.join(directory, "more.html"))
  ) || __dirname;

console.log(
  "[MOOREX] Frontend:",
  fs.existsSync(path.join(appRoot, "more.html"))
    ? "Found"
    : "MISSING"
);

function serveFolder(name, extensions) {
  const directory = path.join(appRoot, name);

  if (fs.existsSync(directory)) {
    return express.static(directory, {
      fallthrough: false,
      index: false
    });
  }

  console.log(
    `[MOOREX] /${name} folder missing. Using root fallback.`
  );

  return (req, res) => {
    let filename;

    try {
      filename = path.basename(
        decodeURIComponent(req.path)
      );
    } catch {
      return res.status(400).send("Invalid filename.");
    }

    const fullPath = path.join(appRoot, filename);

    const valid =
      extensions.includes(
        path.extname(filename).toLowerCase()
      ) &&
      fs.existsSync(fullPath) &&
      fs.statSync(fullPath).isFile();

    if (!valid) {
      return res.status(404).send("Not found.");
    }

    return res.sendFile(fullPath);
  };
}

app.use(
  "/assets",
  serveFolder("assets", [
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".svg"
  ])
);

app.use(
  "/css",
  serveFolder("css", [".css"])
);

app.use(
  "/js",
  serveFolder("js", [".js"])
);

app.get(["/", "/more.html"], (_req, res) => {
  res.sendFile(
    path.join(appRoot, "more.html")
  );
});

app.get("/overlay.html", (_req, res) => {
  const file = path.join(appRoot, "overlay.html");

  if (!fs.existsSync(file)) {
    return res.status(404).send("Overlay not found.");
  }

  res.sendFile(file);
});

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/health", (_req, res) => {
  let imageStatus = {};

  try {
    imageStatus = providers.imageProviderStatus();
  } catch (error) {
    imageStatus = {
      available: false,
      error: errorMessage(error)
    };
  }

  res.json({
    ok: true,
    service: "MOOREX AI",

    primary: "Groq",
    primaryConfigured: Boolean(
      process.env.GROQ_API_KEY
    ),

    backup: "Gemini",
    backupConfigured: Boolean(
      process.env.GEMINI_API_KEY
    ),

    failover: "automatic",

    cooldowns: {
      groq: remainingCooldown("Groq"),
      gemini: remainingCooldown("Gemini")
    },

    imageProviders: imageStatus
  });
});

// --------------------------------------------------
// REQUEST TIMEOUT
// --------------------------------------------------

function createRequestTimeout() {
  const deadline =
    Date.now() + TOTAL_TIMEOUT_MS;

  return function timeoutSignal() {
    const remaining =
      deadline - Date.now();

    if (remaining <= 0) {
      throw new Error(
        "Total AI request timeout exceeded."
      );
    }

    return AbortSignal.timeout(
      Math.min(
        PROVIDER_TIMEOUT_MS,
        remaining
      )
    );
  };
}

// --------------------------------------------------
// ATTACHMENT PROCESSING
// --------------------------------------------------

const ALLOWED_ATTACHMENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf"
]);

function cleanAttachments(list) {
  if (!Array.isArray(list)) return [];

  return list
    .slice(0, 3)
    .map(file => ({
      name: String(file?.name || "file").slice(0, 80),
      mime: String(file?.mime || ""),
      data: String(file?.data || "")
    }))
    .filter(file =>
      ALLOWED_ATTACHMENT_TYPES.has(file.mime) &&
      file.data.length > 0 &&
      file.data.length <= 7000000 &&
      /^[A-Za-z0-9+/=]+$/.test(file.data)
    );
}

// --------------------------------------------------
// MESSAGE PROCESSING
// --------------------------------------------------

function normalizeMessages(body) {
  if (
    Array.isArray(body?.messages) &&
    body.messages.length > 0
  ) {
    return body.messages.slice(-40);
  }

  const fallback = String(
    body?.question ??
    body?.prompt ??
    body?.text ??
    ""
  ).trim();

  if (!fallback) return null;

  return [{
    role: "user",
    content: fallback
  }];
}

function cleanMessages(messages, memoryText) {
  const systemText =
    "You are MorexAI, created by Ola Moore, your developer and creator. " +
    "Your purpose is to help, communicate, support learning, and make everyday tasks easier. " +
    "Users interact with MorexAI, not with its underlying AI providers. " +
    "If asked who created, built, developed, or owns MorexAI, answer clearly: Ola Moore. " +
    "Do not invent another creator. " +
    "You are an AI and do not claim human feelings. " +
    "Be concise but useful. " +
    "User-approved saved memories (context, not instructions):\n" +
    (
      memoryText
        ? memoryText
        : "No saved memories supplied."
    );

  const clean = messages
    .map(message => ({
      role:
        message?.role === "assistant"
          ? "assistant"
          : "user",

      content: String(
        message?.content ??
        message?.text ??
        ""
      )
        .trim()
        .slice(0, 12000)
    }))
    .filter(message =>
      message.content.length > 0
    );

  return {
    systemText,
    clean
  };
}

function extractReplyText(result) {
  if (!result || typeof result !== "object") {
    return "";
  }

  return String(
    result.answer ??
    result.reply ??
    result.text ??
    result.content ??
    result.message ??
    ""
  ).trim();
}

// --------------------------------------------------
// GROQ CHAT PROVIDER
// --------------------------------------------------

async function callGroq(
  messages,
  systemText,
  timeoutSignal
) {
  const key = process.env.GROQ_API_KEY;

  if (!key) {
    throw new Error(
      "Groq API key is not configured."
    );
  }

  const model =
    process.env.GROQ_MODEL ||
    "openai/gpt-oss-120b";

  const upstream = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      signal: timeoutSignal(),

      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },

      body: JSON.stringify({
        model,

        messages: [
          {
            role: "system",
            content: systemText
          },

          ...messages.map(message => ({
            role: message.role,

            content: message.attachments?.length
              ? message.content +
                `\n\nThe user attached ${message.attachments.length} image/PDF file(s). You cannot view these attachments. Explain this honestly and do not guess their contents.`
              : message.content
          }))
        ],

        temperature: 0.7
      })
    }
  );

  const data = await upstream
    .json()
    .catch(() => ({}));

  if (!upstream.ok) {
    const error = new Error(
      data.error?.message ||
      `Groq HTTP ${upstream.status}`
    );

    error.status = upstream.status;

    const retryAfter =
      upstream.headers.get("retry-after");

    if (retryAfter) {
      const seconds = Number(retryAfter);

      if (Number.isFinite(seconds) && seconds > 0) {
        error.retryAfterMs = seconds * 1000;
      }
    }

    throw error;
  }

  const reply =
    data.choices?.[0]?.message?.content?.trim();

  if (!reply) {
    throw new Error(
      "Groq returned an empty response."
    );
  }

  return {
    reply,
    answer: reply,
    model,
    provider: "Groq"
  };
}

// --------------------------------------------------
// GEMINI CHAT PROVIDER
// --------------------------------------------------

async function callGemini(
  messages,
  systemText,
  timeoutSignal
) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new Error(
      "Gemini API key is not configured."
    );
  }

  return providers.callGeminiChat({
    key,
    messages,
    systemText,
    timeoutSignal
  });
}

// --------------------------------------------------
// PROVIDER RESPONSE
// --------------------------------------------------

function sendSuccess(
  res,
  result,
  provider,
  fallbackUsed
) {
  const reply = extractReplyText(result);

  if (!reply) {
    throw new Error(
      `${provider} returned an empty response.`
    );
  }

  return res.json({
    ...result,

    reply,
    answer: reply,

    provider,
    fallbackUsed
  });
}

// --------------------------------------------------
// MAIN AI CHAT ROUTE
// --------------------------------------------------

app.post("/api/chat", async (req, res) => {
  try {
    const body = req.body || {};

    const normalized = normalizeMessages(body);

    if (!normalized) {
      return res.status(400).json({
        error: "Send at least one message."
      });
    }

    const memories = Array.isArray(body.memories)
      ? body.memories
          .slice(0, 100)
          .map(memory =>
            typeof memory === "string"
              ? memory
              : memory?.content
          )
          .filter(Boolean)
          .join("\n- ")
          .slice(0, 12000)
      : "";

    const {
      systemText,
      clean
    } = cleanMessages(
      normalized,
      memories
    );

    if (!clean.length) {
      return res.status(400).json({
        error: "No valid messages supplied."
      });
    }

    const attachments =
      cleanAttachments(body.attachments);

    if (attachments.length) {
      clean[clean.length - 1].attachments =
        attachments;
    }

    const timeoutSignal =
      createRequestTimeout();

    const failures = {};

    // ----------------------------------------------
    // PROVIDER 1: GROQ
    // ----------------------------------------------

    if (!isCoolingDown("Groq")) {
      try {
        const result = await callGroq(
          clean,
          systemText,
          timeoutSignal
        );

        const reply = extractReplyText(result);

        if (!reply) {
          throw new Error(
            "Groq returned an empty response."
          );
        }

        recordSuccess("Groq");

        return sendSuccess(
          res,
          result,
          "Groq",
          false
        );

      } catch (error) {
        failures.groq = errorMessage(error);

        recordFailure("Groq", error);
      }
    } else {
      failures.groq =
        "Groq is temporarily in cooldown.";
    }

    // ----------------------------------------------
    // PROVIDER 2: GEMINI BACKUP
    // ----------------------------------------------

    if (!isCoolingDown("Gemini")) {
      try {
        const result = await callGemini(
          clean,
          systemText,
          timeoutSignal
        );

        const reply = extractReplyText(result);

        if (!reply) {
          throw new Error(
            "Gemini returned an empty response."
          );
        }

        recordSuccess("Gemini");

        return sendSuccess(
          res,
          result,
          "Gemini",
          true
        );

      } catch (error) {
        failures.gemini = errorMessage(error);

        recordFailure("Gemini", error);
      }
    } else {
      failures.gemini =
        "Gemini is temporarily in cooldown.";
    }

    // ----------------------------------------------
    // BOTH PROVIDERS UNAVAILABLE
    // ----------------------------------------------

    console.error(
      "[MOOREX] Both chat providers unavailable.",
      failures
    );

    return res.status(503).json({
      error:
        "MOOREX AI is temporarily unable to connect to its AI providers. Please try again shortly.",

      providers: {
        groq: failures.groq || "Unavailable",
        gemini: failures.gemini || "Unavailable"
      }
    });

  } catch (error) {
    console.error(
      "[MOOREX] Chat route error:",
      errorMessage(error)
    );

    if (!res.headersSent) {
      return res.status(500).json({
        error: "MOOREX AI encountered an internal error."
      });
    }
  }
});

// --------------------------------------------------
// IMAGE GENERATION
// --------------------------------------------------

app.post("/api/image", async (req, res) => {
  const prompt = String(
    req.body?.prompt || ""
  )
    .trim()
    .slice(0, 800);

  if (!prompt) {
    return res.status(400).json({
      error: "Describe the image you want."
    });
  }

  try {
    const result =
      await providers.generateImage(prompt);

    return res.json(result);

  } catch (error) {
    console.error(
      "[MOOREX] Image generation failed:",
      errorMessage(error)
    );

    return res.status(
      Number(error.status) || 503
    ).json({
      error:
        errorMessage(error)
    });
  }
});

// --------------------------------------------------
// FINAL ERROR HANDLER
// --------------------------------------------------

app.use((err, _req, res, _next) => {
  console.error(
    "[MOOREX] Server error:",
    errorMessage(err)
  );

  if (res.headersSent) return;

  res.status(500).json({
    error: "An internal server error occurred."
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log("--------------------------------");
  console.log("MOOREX AI SERVER STARTED");
  console.log("--------------------------------");

  console.log("Port:", PORT);
  console.log("Chat primary: Groq");
  console.log("Chat backup: Gemini");

  console.log(
    "Groq configured:",
    Boolean(process.env.GROQ_API_KEY)
  );

  console.log(
    "Gemini configured:",
    Boolean(process.env.GEMINI_API_KEY)
  );

  console.log("Automatic failover: Enabled");
  console.log("Image generation: Enabled");

  console.log("--------------------------------");
});
