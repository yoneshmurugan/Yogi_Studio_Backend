// src/handlers/apiHandler.js

// We will build these controller files in Phase 3
const adminRoutes = require('../routes/admin');
const customerRoutes = require('../routes/customer');
const portfolioRoutes = require('../routes/portfolio');
const aiEventsRoutes = require('../routes/aiEvents');
const leadsRoutes = require('../routes/leads');

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Allowed origins for CORS (Vercel Frontend + Local Dev + Mobile Capacitor)
const ALLOWED_ORIGINS = [
  "https://yogidigitalstudio.in",
  "https://www.yogidigitalstudio.in",
  "http://localhost:5173", // Local Web Development
  "http://localhost",      // Capacitor Android App (HTTP)
  "https://localhost",     // Capacitor Android App (HTTPS)
  "capacitor://localhost"  // Capacitor iOS App
];

exports.handler = async (event) => {
  const { httpMethod, path, body, headers, queryStringParameters, requestContext } = event;
  
  // Extract the Origin from the request headers
  const origin = headers?.origin || headers?.Origin || "";
  
  // If the request comes from an allowed origin, reflect it. Otherwise fallback to the main domain.
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : "https://yogidigitalstudio.in";

  // Helper function scoped inside the handler so it can safely inject the origin
  const zlib = require('zlib');
  const acceptEncoding = (headers?.['accept-encoding'] || headers?.['Accept-Encoding'] || '').toLowerCase();
  const clientAcceptsGzip = acceptEncoding.includes('gzip');
  const sendResponse = (statusCode, responseBody) => {
    const jsonStr = JSON.stringify(responseBody);
    // Compress payloads > 1MB when the client supports gzip, or unconditionally above 4.5MB to stay under Lambda's 6MB limit
    if (jsonStr.length > 1024 * 1024 && (clientAcceptsGzip || jsonStr.length > 4.5 * 1024 * 1024)) {
      return {
        statusCode,
        headers: {
          "Access-Control-Allow-Origin": allowedOrigin,
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Allow-Methods": "OPTIONS, GET, POST, PUT, PATCH, DELETE",
          "Access-Control-Allow-Credentials": "true",
          "Content-Type": "application/json",
          "Content-Encoding": "gzip"
        },
        body: zlib.gzipSync(jsonStr).toString('base64'),
        isBase64Encoded: true
      };
    }
    return {
      statusCode,
      headers: {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "OPTIONS, GET, POST, PUT, PATCH, DELETE",
        "Access-Control-Allow-Credentials": "true",
        "Content-Type": "application/json"
      },
      body: jsonStr
    };
  };

  // 1. Handle CORS Preflight Requests (Browser security check)
  if (httpMethod === "OPTIONS") {
    return sendResponse(200, { message: "CORS OK" });
  }

  // 2. Safely parse the incoming JSON payload (if it exists)
  let parsedBody = null;
  if (body) {
    try {
      const rawBody = event.isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      parsedBody = JSON.parse(rawBody);
    } catch (error) {
      return sendResponse(400, { error: "Invalid JSON payload" });
    }
  }

  try {
    // ==========================================
    // 3. THE ROUTING ENGINE
    // ==========================================

    // ---- A. ADMIN ROUTES ----
    if (path.startsWith("/api/v1/admin")) {
      
      // Admin Authentication Middleware
      const authHeader = headers?.authorization || headers?.Authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return sendResponse(401, { error: "Missing or invalid authorization header" });
      }

      const idToken = authHeader.split("Bearer ")[1];
      try {
        const adminAuth = require('../utils/firebaseAdmin');
        const decodedToken = await adminAuth.auth().verifyIdToken(idToken);
        
        // Verify the user's email matches the configured Admin Email(s)
        const authorizedEmailsString = process.env.ADMIN_EMAIL || "admin@yogi.studio,nsbalamurukan1980@gmail.com";
        const authorizedEmails = authorizedEmailsString.split(',').map(e => e.trim());
        
        if (!decodedToken.email || !authorizedEmails.includes(decodedToken.email)) {
          console.error(`Unauthorized admin access attempt by: ${decodedToken.email}`);
          return sendResponse(403, { error: "Forbidden: You are not authorized as an admin" });
        }
      } catch (authError) {
        console.error("Admin Auth Error:", authError);
        return sendResponse(401, { error: "Unauthorized or expired token" });
      }

      // User Management
      if (path === "/api/v1/admin/users" && httpMethod === "POST") {
        return await adminRoutes.createUser(parsedBody, sendResponse);
      }
      if (path === "/api/v1/admin/users" && httpMethod === "GET") {
        return await adminRoutes.listUsers(queryStringParameters, sendResponse);
      }
      const userPhoneMatch = path.match(/^\/api\/v1\/admin\/users\/([^\/]+)\/phone$/);
      if (userPhoneMatch && httpMethod === "PATCH") {
        const phone = safeDecode(userPhoneMatch[1]);
        return await adminRoutes.updateUserPhone(phone, parsedBody, sendResponse);
      }
      const userRemindMatch = path.match(/^\/api\/v1\/admin\/users\/([^\/]+)\/remind$/);
      if (userRemindMatch && httpMethod === "POST") {
        const phone = safeDecode(userRemindMatch[1]);
        return await aiEventsRoutes.remindUserSelection(phone, parsedBody, sendResponse);
      }
      const userMatch = path.match(/^\/api\/v1\/admin\/users\/(.+)$/);
      if (userMatch && httpMethod === "DELETE") {
        const phone = safeDecode(userMatch[1]);
        return await adminRoutes.deleteUser(phone, sendResponse);
      }

      // Event Management
      if (path === "/api/v1/admin/events" && httpMethod === "POST") {
        return await adminRoutes.createEvent(parsedBody, sendResponse);
      }
      if (path === "/api/v1/admin/events" && httpMethod === "GET") {
        return await adminRoutes.listEvents(queryStringParameters, sendResponse);
      }
      const folderAckMatch = path.match(/^\/api\/v1\/admin\/events\/([^\/]+)\/folders\/([^\/]+)\/acknowledge$/);
      if (folderAckMatch && httpMethod === "PATCH") {
        return await adminRoutes.acknowledgeFolderDownload(
          safeDecode(folderAckMatch[1]),
          safeDecode(folderAckMatch[2]),
          queryStringParameters?.phone,
          parsedBody,
          sendResponse
        );
      }
      const eventMatch = path.match(/^\/api\/v1\/admin\/events\/([^\/]+)$/);
      if (eventMatch && httpMethod === "DELETE") {
        const eventId = safeDecode(eventMatch[1]);
        const phone = queryStringParameters?.phone;
        return await adminRoutes.deleteEvent(eventId, phone, sendResponse);
      }
      if (eventMatch && httpMethod === "PATCH") {
        const eventId = safeDecode(eventMatch[1]);
        const phone = queryStringParameters?.phone;
        return await adminRoutes.updateEvent(eventId, phone, parsedBody, sendResponse);
      }

      // Admin Notifications
      if (path === "/api/v1/admin/notifications" && httpMethod === "GET") {
        return await adminRoutes.listNotifications(queryStringParameters, sendResponse);
      }
      if (path === "/api/v1/admin/notifications/read-all" && httpMethod === "POST") {
        return await adminRoutes.markAllNotificationsRead(sendResponse);
      }
      if (path === "/api/v1/admin/notifications/broadcast" && httpMethod === "POST") {
        return await aiEventsRoutes.broadcastAdminPush(parsedBody, sendResponse);
      }
      if (path === "/api/v1/admin/push-history" && httpMethod === "GET") {
        return await aiEventsRoutes.getAdminPushHistory(queryStringParameters, sendResponse);
      }
      const notifReadMatch = path.match(/^\/api\/v1\/admin\/notifications\/([^\/]+)\/read$/);
      if (notifReadMatch && httpMethod === "PATCH") {
        return await adminRoutes.markNotificationRead(safeDecode(notifReadMatch[1]), sendResponse);
      }

      // AI Event Guest Push Notify & Admin Test Push
      if (path === "/api/v1/admin/push/test" && httpMethod === "POST") {
        return await aiEventsRoutes.sendTestPush(parsedBody, sendResponse);
      }
      if (path === "/api/v1/admin/push/register" && httpMethod === "POST") {
        return await leadsRoutes.registerAdminPush(parsedBody, sendResponse);
      }
      if (path === "/api/v1/admin/push/unregister" && httpMethod === "POST") {
        return await leadsRoutes.unregisterAdminPush(parsedBody, sendResponse);
      }
      if (path === "/api/v1/admin/ai-events/stats" && httpMethod === "GET") {
        return await leadsRoutes.getAiEventStats(sendResponse);
      }
      const aiNotifyMatch = path.match(/^\/api\/v1\/admin\/ai-events\/([^\/]+)\/notify$/);
      if (aiNotifyMatch && httpMethod === "POST") {
        return await aiEventsRoutes.notifyAiEventGuests(safeDecode(aiNotifyMatch[1]), sendResponse);
      }

      // Leads Management
      if (path === "/api/v1/admin/leads" && httpMethod === "GET") {
        return await leadsRoutes.listLeads(queryStringParameters, sendResponse);
      }
      const leadMatch = path.match(/^\/api\/v1\/admin\/leads\/([^\/]+)$/);
      if (leadMatch && httpMethod === "PATCH") {
        return await leadsRoutes.updateLead(safeDecode(leadMatch[1]), parsedBody, sendResponse);
      }
      if (leadMatch && httpMethod === "DELETE") {
        return await leadsRoutes.deleteLead(safeDecode(leadMatch[1]), sendResponse);
      }

      // Portfolio Management
      if (path === "/api/v1/admin/portfolio" && httpMethod === "POST") {
        return await portfolioRoutes.createPortfolioItem(parsedBody, sendResponse);
      }
      const portfolioMatch = path.match(/^\/api\/v1\/admin\/portfolio\/([^\/]+)$/);
      if (portfolioMatch && httpMethod === "DELETE") {
        const itemId = portfolioMatch[1];
        return await portfolioRoutes.deletePortfolioItem(itemId, sendResponse);
      }
    }

    // ---- B. PUBLIC ROUTES ----
    if (path.startsWith("/api/v1/public")) {
      if (path === "/api/v1/public/portfolio" && httpMethod === "GET") {
        return await portfolioRoutes.getPortfolio(queryStringParameters, sendResponse);
      }

      const aiSubMatch = path.match(/^\/api\/v1\/public\/ai-events\/([^\/]+)\/subscribe$/);
      if (aiSubMatch && httpMethod === "POST") {
        return await aiEventsRoutes.subscribeAiEvent(safeDecode(aiSubMatch[1]), parsedBody, sendResponse);
      }

      const aiUnsubMatch = path.match(/^\/api\/v1\/public\/ai-events\/([^\/]+)\/unsubscribe$/);
      if (aiUnsubMatch && httpMethod === "POST") {
        return await aiEventsRoutes.unsubscribeAiEvent(safeDecode(aiUnsubMatch[1]), parsedBody, sendResponse);
      }

      if (path === "/api/v1/public/push-devices/register" && httpMethod === "POST") {
        return await aiEventsRoutes.registerPushDevice(parsedBody, sendResponse);
      }

      if (path === "/api/v1/public/deferred-link" && httpMethod === "POST") {
        return await aiEventsRoutes.createDeferredLink(parsedBody, headers, requestContext, sendResponse);
      }

      if (path === "/api/v1/public/deferred-link/claim" && httpMethod === "POST") {
        return await aiEventsRoutes.claimDeferredLink(parsedBody, headers, requestContext, sendResponse);
      }

      if (path === "/api/v1/public/leads" && httpMethod === "POST") {
        return await leadsRoutes.submitAiLead(parsedBody, sendResponse);
      }

      if (path === "/api/v1/public/enquiries" && httpMethod === "POST") {
        return await leadsRoutes.submitEnquiry(parsedBody, sendResponse);
      }

      const aiTrackMatch = path.match(/^\/api\/v1\/public\/ai-events\/([^\/]+)\/track$/);
      if (aiTrackMatch && httpMethod === "POST") {
        return await leadsRoutes.trackAiEventMetric(safeDecode(aiTrackMatch[1]), parsedBody, sendResponse);
      }
    }

    // ---- C. CUSTOMER ROUTES ----
    if (path.startsWith("/api/v1/customer")) {
      
      // Customer Auth (Validating Firebase token & creating session)
      if (path === "/api/v1/customer/auth/verify-otp" && httpMethod === "POST") {
        return await customerRoutes.verifyCustomerOtp(parsedBody, sendResponse);
      }

      // Pre-check phone
      if (path === "/api/v1/customer/auth/check-phone" && httpMethod === "POST") {
        return await customerRoutes.checkPhone(parsedBody, sendResponse);
      }

      // Silent 365-day session refresh
      if (path === "/api/v1/customer/auth/refresh" && httpMethod === "POST") {
        return await customerRoutes.refreshSession(headers, sendResponse);
      }

      // Customer push token binding & sign-out cleanup
      if (path === "/api/v1/customer/push/register" && httpMethod === "POST") {
        return await aiEventsRoutes.registerCustomerPush(parsedBody, headers, sendResponse);
      }
      if (path === "/api/v1/customer/push/unregister" && httpMethod === "POST") {
        return await aiEventsRoutes.unregisterCustomerPush(parsedBody, headers, sendResponse);
      }
      
      // Fetch Active Gallery Data
      if (path === "/api/v1/customer/events/current" && httpMethod === "GET") {
        return await customerRoutes.getCurrentEvent(headers, sendResponse);
      }
      
      // Submit Photo Selections (Regex used to extract eventId from URL)
      const submitMatch = path.match(/^\/api\/v1\/customer\/events\/([^\/]+)\/submit-selections$/);
      if (submitMatch && httpMethod === "POST") {
        const eventId = submitMatch[1]; // Extracts the dynamic ID from the path
        return await customerRoutes.submitSelections(eventId, parsedBody, headers, sendResponse);
      }
      
      // Revert Photo Selections
      const revertMatch = path.match(/^\/api\/v1\/customer\/events\/([^\/]+)\/revert-selections$/);
      if (revertMatch && httpMethod === "POST") {
        const eventId = revertMatch[1];
        return await customerRoutes.revertSelections(eventId, headers, sendResponse);
      }

      // Save Photo Selection Progress (Cross-device sync)
      const progressMatch = path.match(/^\/api\/v1\/customer\/events\/([^\/]+)\/progress$/);
      if (progressMatch && httpMethod === "PATCH") {
        const eventId = safeDecode(progressMatch[1]);
        return await customerRoutes.saveProgress(eventId, parsedBody, headers, sendResponse);
      }

      // Save Per-Folder Selection Progress & Notify Admin
      const folderSaveMatch = path.match(/^\/api\/v1\/customer\/events\/([^\/]+)\/folders\/([^\/]+)\/save$/);
      if (folderSaveMatch && httpMethod === "POST") {
        return await customerRoutes.saveFolderProgress(
          safeDecode(folderSaveMatch[1]),
          safeDecode(folderSaveMatch[2]),
          parsedBody,
          headers,
          sendResponse
        );
      }
    }

    // 4. Fallback 404 Error if the route doesn't match anything above
    return sendResponse(404, { error: `Route ${httpMethod} ${path} not found` });

  } catch (error) {
    // 5. Global Error Handler (Prevents the API from crashing silently)
    console.error("Global API Error:", error);
    return sendResponse(500, { 
      error: "Internal Server Error", 
      details: error.message 
    });
  }
};