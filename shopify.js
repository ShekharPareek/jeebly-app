import { LATEST_API_VERSION } from "@shopify/shopify-api";
import { shopifyApp } from "@shopify/shopify-app-express";
import { restResources } from "@shopify/shopify-api/rest/admin/2024-07";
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

const mongoUri = process.env.MONGODB_URI || process.env.DB_URI ||'mongodb+srv://vishalmaheshwar:Newday@123@jeebly-app.z0e08.mongodb.net/?retryWrites=true&w=majority&appName=Jeebly-app';

if (!mongoUri) {
  throw new Error("Missing required environment variable: DB_URI (or MONGODB_URI)");
}

const sessionStorage = new MongoDBSessionStorage(
  mongoUri,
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
    apiVersion: LATEST_API_VERSION,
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
});

function getOfflineSessionId(shop) {
  return shopify.api.session.getOfflineId(shop);
}

export const tokenManager = {
  getOfflineSession(shop) {
    return sessionStorage.loadSession(getOfflineSessionId(shop));
  },
  async getAccessToken(shop) {
    const session = await sessionStorage.loadSession(getOfflineSessionId(shop));
    return session?.accessToken ?? null;
  },
  saveSession(session) {
    return sessionStorage.storeSession(session);
  },
  deleteOfflineSession(shop) {
    return sessionStorage.deleteSession(getOfflineSessionId(shop));
  },
};

export default shopify;