import { ApiVersion } from "@shopify/shopify-api";
import { shopifyApp } from "@shopify/shopify-app-express";
import { restResources } from "@shopify/shopify-api/rest/admin/2026-07";
import 'dotenv/config';
import { MongoDBSessionStorage } from "@shopify/shopify-app-session-storage-mongodb";


const requiredEnvironmentVariables = [
  "SHOPIFY_API_KEY",
  "SHOPIFY_API_SECRET",
  "SHOPIFY_SCOPES",
  "SHOPIFY_HOST",
];

const missingEnvironmentVariables = requiredEnvironmentVariables.filter(
  (name) => !process.env[name],
);

if (missingEnvironmentVariables.length > 0) {
  throw new Error(
    `Missing required environment variables: ${missingEnvironmentVariables.join(", ")}`,
  );
}

const mongoUri = process.env.MONGODB_URI || process.env.DB_URI;

if (!mongoUri) {
  throw new Error("Missing required environment variable: DB_URI (or MONGODB_URI)");
}

const sessionStorage = new MongoDBSessionStorage(
  new URL(mongoUri),
  process.env.MONGODB_DATABASE || process.env.DB_NAME || "jeebly-app",
);


// /// Manually create __dirname for ES module
// const __filename = fileURLToPath(import.meta.url);
// const __dirname = path.dirname(__filename);

// // Use the writable /tmp directory for SQLite storage
// const dbDirectory = '/tmp';

// // Ensure the directory exists (although /tmp typically exists on most systems)
// if (!fs.existsSync(dbDirectory)) {
//   fs.mkdirSync(dbDirectory);  // Should succeed as /tmp is writable
// }

// Define the full path to the SQLite database file in /tmp
// const dbPath = path.join(dbDirectory, 'sessions.db');
// const sessionDb = new SQLiteSessionStorage(dbPath);  // Use SQLite session storage in /tmp

const shopify = shopifyApp({
  api: {
    apiVersion: ApiVersion.July26,
    apiKey: process.env.SHOPIFY_API_KEY,
    apiSecretKey: process.env.SHOPIFY_API_SECRET,
    scopes: process.env.SHOPIFY_SCOPES,
    hostName: process.env.SHOPIFY_HOST,
    restResources,
  },
  auth: {
    path: "/api/auth",
    callbackPath: "/api/auth/callback",
  },
  webhooks: {
    path: "/api/webhooks",
  },
  sessionStorage,
  future: {
    expiringOfflineAccessTokens: true,
  },
});

function getOfflineSessionId(shop) {
  return shopify.api.session.getOfflineId(shop);
}

export const tokenManager = {
  getOfflineSession(shop) {
    return shopify.ensureValidOfflineSession(shop);
  },
  async getAccessToken(shop) {
    const session = await shopify.ensureValidOfflineSession(shop);
    return session?.accessToken ?? null;
  },
  saveSession(session) {
    return sessionStorage.storeSession(session);
  },
  deleteOfflineSession(shop) {
    return sessionStorage.deleteSession(getOfflineSessionId(shop));
  },
  async migrateOfflineToken(shop) {
    const shopDomain = String(shop).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) {
      throw new Error("Provide the shop's myshopify.com domain");
    }

    const session = await sessionStorage.loadSession(getOfflineSessionId(shopDomain));
    if (!session || session.isOnline || !session.accessToken) {
      throw new Error(`No offline Shopify session found for ${shopDomain}`);
    }

    if (session.refreshToken && session.refreshTokenExpires) {
      return { shop: shopDomain, migrated: false, reason: "already-expiring" };
    }

    const response = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        client_id: process.env.SHOPIFY_API_KEY,
        client_secret: process.env.SHOPIFY_API_SECRET,
        subject_token: session.accessToken,
        subject_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
        requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
        expiring: "1",
      }),
    });

    const tokenData = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        `Shopify token migration failed (${response.status}): ${tokenData.error || "request rejected"}`,
      );
    }

    if (
      !tokenData.access_token ||
      !tokenData.refresh_token ||
      !tokenData.expires_in ||
      !tokenData.refresh_token_expires_in
    ) {
      throw new Error("Shopify returned an incomplete expiring-token response");
    }

    const now = Date.now();
    session.accessToken = tokenData.access_token;
    session.expires = new Date(now + tokenData.expires_in * 1000);
    session.refreshToken = tokenData.refresh_token;
    session.refreshTokenExpires = new Date(
      now + tokenData.refresh_token_expires_in * 1000,
    );

    const saved = await sessionStorage.storeSession(session);
    if (!saved) {
      throw new Error("Could not save the migrated Shopify session to MongoDB");
    }

    return { shop: shopDomain, migrated: true, expiresAt: session.expires.toISOString() };
  },
};

export default shopify;