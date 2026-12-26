
import dns from "node:dns";

dns.setServers(["8.8.8.8"]);

import "dotenv/config";
import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";

const app = express();
app.set("trust proxy", 1);

const PORT = process.env.PORT || 5000;

app.disable("x-powered-by");

app.use(helmet());

app.use(cors({
  origin: (origin, callback) => {
    const allowed = (process.env.FRONTEND_URL || "http://localhost:5173")
      .split(",")
      .map(value => value.trim())
      .filter(Boolean);

    if (!origin || allowed.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error("Origin is not allowed by CORS"));
  },
}));

app.use(express.json({ limit: "20kb" }));

// Contact form rate limiter
const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    message: "Too many messages. Please try again later.",
  },
});

// MongoDB schema
const contactSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 80,
  },
  email: {
    type: String,
    required: true,
    trim: true,
    lowercase: true,
    maxlength: 254,
  },
  subject: {
    type: String,
    trim: true,
    maxlength: 120,
    default: "",
  },
  message: {
    type: String,
    required: true,
    trim: true,
    minlength: 10,
    maxlength: 3000,
  },
  emailNotification: {
    type: String,
    enum: ["sent", "not-configured", "failed"],
    default: "not-configured",
  },
}, {
  timestamps: true,
});

const ContactMessage = mongoose.model(
  "ContactMessage",
  contactSchema
);

// Check Resend configuration
function emailConfigured() {
  return Boolean(
    process.env.RESEND_API_KEY &&
    process.env.CONTACT_TO_EMAIL &&
    process.env.CONTACT_FROM_EMAIL
  );
}

// Send email using Resend HTTPS API
async function sendNotification(message) {
  if (!emailConfigured()) {
    console.log("Email notification not configured.");
    return "not-configured";
  }

  try {
    const response = await fetch(
      "https://api.resend.com/emails",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: process.env.CONTACT_FROM_EMAIL,
          to: [process.env.CONTACT_TO_EMAIL],
          reply_to: message.email,
          subject: `Portfolio Contact: ${message.subject || "New Message"}`,
          text: [
            `Name: ${message.name}`,
            `Email: ${message.email}`,
            `Subject: ${message.subject || "(Not provided)"}`,
            "",
            message.message,
          ].join("\n"),
        }),
        signal: AbortSignal.timeout(10000),
      }
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Resend email failed:", result);
      return "failed";
    }

    console.log("Email notification sent:", result.id);
    return "sent";

  } catch (error) {
    console.error("Email notification error:", error.message);
    return "failed";
  }
}

// Update email status in MongoDB in background
async function processEmailNotification(message) {
  try {
    const status = await sendNotification(message);

    await ContactMessage.updateOne(
      { _id: message._id },
      { $set: { emailNotification: status } }
    );

  } catch (error) {
    console.error("Background email processing error:", error.message);
  }
}

// Health check
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    database:
      mongoose.connection.readyState === 1
        ? "connected"
        : "not-connected",
  });
});

// Contact form API
app.post(
  "/api/contact",
  contactLimiter,
  async (req, res, next) => {
    try {
      const name =
        typeof req.body.name === "string"
          ? req.body.name.trim()
          : "";

      const email =
        typeof req.body.email === "string"
          ? req.body.email.trim().toLowerCase()
          : "";

      const subject =
        typeof req.body.subject === "string"
          ? req.body.subject.trim()
          : "";

      const message =
        typeof req.body.message === "string"
          ? req.body.message.trim()
          : "";

      // Validation
      if (name.length < 2 || name.length > 80) {
        return res.status(400).json({
          message: "Name must be between 2 and 80 characters.",
        });
      }

      if (
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      ) {
        return res.status(400).json({
          message: "Please enter a valid email address.",
        });
      }

      if (subject.length > 120) {
        return res.status(400).json({
          message: "Subject must be 120 characters or fewer.",
        });
      }

      if (message.length < 10 || message.length > 3000) {
        return res.status(400).json({
          message: "Message must be between 10 and 3000 characters.",
        });
      }

      if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({
          message: "Message service is temporarily unavailable.",
        });
      }

      // Save message first
      const savedMessage = await ContactMessage.create({
        name,
        email,
        subject,
        message,
      });

      // Start email in background; do not block the form response
      void processEmailNotification(savedMessage);

      return res.status(201).json({
        success: true,
        message: "Thanks! Your message has been received successfully.",
      });

    } catch (error) {
      return next(error);
    }
  }
);

// Global error handler
app.use((error, _req, res, _next) => {
  console.error("API error:", error.message);

  if (error.message === "Origin is not allowed by CORS") {
    return res.status(403).json({
      message: "This website origin is not allowed.",
    });
  }

  return res.status(500).json({
    message: "Something went wrong. Please try again later.",
  });
});

// Start server
async function start() {
  if (!process.env.MONGODB_URI) {
    console.error("Missing MONGODB_URI.");
    process.exit(1);
  }

  try {
    await mongoose.connect(process.env.MONGODB_URI);

    console.log("Connected to MongoDB.");

    app.listen(PORT, () => {
      console.log(`Portfolio API running on port ${PORT}`);
    });

  } catch (error) {
    console.error("Could not connect to MongoDB:", error.message);
    process.exit(1);
  }
}

start();
