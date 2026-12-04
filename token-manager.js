// tokenManager.js
// Keeps Shopify offline access tokens fresh.
//
// How it works:
//  - Sessions stay in the same Mongo collection (shopify_sessions) the library already uses.
//  - A session that has NOT been migrated has no `refreshToken` field. It is used exactly as
//    before, so deploying this file changes nothing until a shop is migrated.
//  - A migrated session has: accessToken, refreshToken, accessTokenExpiresAt, refreshTokenExpiresAt.
//    When the access token is about to expire, it is refreshed and saved back to the same document.
//  - A small lock field (refreshLockUntil) stops two serverless requests from refreshing the same
//    shop at the same time (Shopify rotates the refresh token on every refresh).
//
// Env variables used (same names as backup-sessions.js; change them if yours differ):
//   MONGODB_URL, MONGODB_DB_NAME, SESSION_COLLECTION (optional), SHOPIFY_API_KEY, SHOPIFY_API_SECRET
//
// Install once:  npm install mongodb

// NOTE: 'mongodb' is loaded lazily (inside sessionsCollection) so that, if the package is
// missing, the app still starts and only the token refresh is skipped.

const REFRESH_BEFORE_MS = 5 * 60 * 1000; // refresh when less than 5 minutes are left
const LOCK_MS = 30 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let clientPromise;

// The first name that has a value is used. Put the names you really use in Vercel at the front.
// (It must be the SAME variable that shopify.js reads for MongoDBSessionStorage.)
const MONGO_URI = 'mongodb+srv://vishalmaheshwar:Newday@123@jeebly-app.z0e08.mongodb.net/?retryWrites=true&w=majority&appName=Jeebly-app';   // yahan connection string, single quotes ke andar
const DB_NAME = 'jeebly-app';     // yahan DB ka naam, jaise 'jeebly-app'

function readEnv(names) {
    for (const name of names) {
        if (process.env[name]) return process.env[name];
    }
    return undefined;
}

// Env is read lazily because index.js calls dotenv.config() after its imports run.
export async function sessionsCollection() {
    if (!clientPromise) {
        const url = readEnv(URL_ENV_NAMES);
        if (!url) {
            // Only variable NAMES are printed, never values.
            const names = Object.keys(process.env).filter((k) => /mongo|db|database|url|uri/i.test(k));
            throw new Error(
                `No Mongo URL found. Checked: ${URL_ENV_NAMES.join(', ')}. ` +
                `Env names that look related: ${names.join(', ') || 'none'}`
            );
        }
        const { MongoClient } = await import('mongodb');
        // new URL() fixes an unencoded "@" inside the password, exactly like the
        // MongoDBSessionStorage library does for shopify.js
        clientPromise = new MongoClient(new URL(url).toString())
            .connect()
            .catch((error) => {
                clientPromise = undefined; // do not keep a failed connection
                throw error;
            });
    }
    const client = await clientPromise;
    return client
        .db(readEnv(DB_ENV_NAMES) || 'jeebly-app')
        .collection(process.env.SESSION_COLLECTION || 'shopify_sessions');
}

// POST https://{shop}/admin/oauth/access_token (used for refresh and for migration)
export async function requestTokens(shop, params) {
    const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: new URLSearchParams({
            client_id: process.env.SHOPIFY_API_KEY,
            client_secret: process.env.SHOPIFY_API_SECRET,
            ...params,
        }),
        signal: AbortSignal.timeout(10000),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
}

// Turns Shopify's token response into the fields we store in Mongo
export function tokenFields(data) {
    const now = Date.now();
    return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        accessTokenExpiresAt: new Date(now + Number(data.expires_in) * 1000),
        refreshTokenExpiresAt: new Date(now + Number(data.refresh_token_expires_in) * 1000),
        tokenUpdatedAt: new Date(),
    };
}

function needsRefresh(doc) {
    if (!doc.accessTokenExpiresAt) return true;
    return new Date(doc.accessTokenExpiresAt).getTime() - Date.now() < REFRESH_BEFORE_MS;
}

// Returns a valid access token for the shop (refreshing it if needed).
export async function getFreshAccessToken(shop) {
    const col = await sessionsCollection();
    const id = `offline_${shop}`;

    let doc = await col.findOne({ id });
    if (!doc) return null;
    if (!doc.refreshToken) return doc.accessToken; // old non-expiring token, not migrated yet
    if (!needsRefresh(doc)) return doc.accessToken;

    // Try to take the lock
    const now = Date.now();
    const lock = await col.updateOne(
        {
            id,
            $or: [
                { refreshLockUntil: { $exists: false } },
                { refreshLockUntil: { $lt: new Date(now) } },
            ],
        },
        { $set: { refreshLockUntil: new Date(now + LOCK_MS) } }
    );

    if (lock.modifiedCount === 0) {
        // Another request is refreshing this shop right now: wait for it (max ~8 seconds)
        for (let i = 0; i < 16; i++) {
            await sleep(500);
            doc = await col.findOne({ id });
            if (doc && !needsRefresh(doc)) return doc.accessToken;
        }
        return doc?.accessToken;
    }

    try {
        doc = await col.findOne({ id }); // read again, it may have just been refreshed
        if (!needsRefresh(doc)) return doc.accessToken;

        const result = await requestTokens(shop, {
            grant_type: 'refresh_token',
            refresh_token: doc.refreshToken,
        });

        if (!result.ok || !result.data.access_token || !result.data.refresh_token) {
            console.error(
                `Token refresh failed for ${shop}: HTTP ${result.status} ${result.data?.error || ''}`
            );
            // 401 = refresh token is invalid or expired: the merchant must reopen the app
            if (result.status === 401) {
                await col.updateOne({ id }, { $set: { needsReauth: true } });
            }
            return doc.accessToken;
        }

        const fields = tokenFields(result.data);
        await col.updateOne({ id }, { $set: fields, $unset: { needsReauth: '' } });
        return fields.accessToken;
    } catch (error) {
        console.error(`Token refresh error for ${shop}: ${error.message}`);
        return doc?.accessToken;
    } finally {
        await col.updateOne({ id }, { $unset: { refreshLockUntil: '' } });
    }
}

// For webhook handlers: load the offline session and make sure its token is fresh.
export async function getFreshOfflineSession(shopify, shop) {
    const session = await shopify.config.sessionStorage.loadSession(
        shopify.api.session.getOfflineId(shop)
    );
    if (!session) return session;

    // Fail-safe: if anything goes wrong here (Mongo, env, network), keep the session
    // exactly as the old code returned it, so the webhook flow keeps working.
    try {
        const token = await getFreshAccessToken(shop);
        if (token && token !== session.accessToken) session.accessToken = token;
    } catch (error) {
        console.error(`getFreshOfflineSession fallback for ${shop}: ${error.message}`);
    }
    return session;
}

// For the /api/* routes: put this AFTER shopify.validateAuthenticatedSession()
export async function refreshSessionMiddleware(req, res, next) {
    try {
        const session = res.locals?.shopify?.session;
        if (session && !session.isOnline) {
            const token = await getFreshAccessToken(session.shop);
            if (token && token !== session.accessToken) session.accessToken = token;
        }
    } catch (error) {
        console.error(`refreshSessionMiddleware error: ${error.message}`);
    }
    next();
}
