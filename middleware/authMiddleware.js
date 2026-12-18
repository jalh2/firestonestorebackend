const crypto = require('crypto');
const User = require('../models/User');

const AUTH_SECRET =
  process.env.AUTH_SECRET ||
  process.env.JWT_SECRET ||
  'firestone-store-hmac-auth-secret-v1';

const TOKEN_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

const toBase64Url = (input) =>
  Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

const fromBase64Url = (str) => {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8');
};

const signToken = (user) => {
  const payload = {
    userId: String(user._id || user.userId || ''),
    username: String(user.username || ''),
    userType: String(user.userType || ''),
    store: String(user.store || ''),
    iat: Math.floor(Date.now() / 1000)
  };
  const payloadEncoded = toBase64Url(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(payloadEncoded)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  return `${payloadEncoded}.${signature}`;
};

const verifyToken = (token) => {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadEncoded, providedSig] = parts;
  if (!payloadEncoded || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(payloadEncoded)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const payload = JSON.parse(fromBase64Url(payloadEncoded));
    if (!payload || !payload.userId || !payload.username) return null;
    if (
      payload.iat &&
      Math.floor(Date.now() / 1000) - payload.iat > TOKEN_MAX_AGE_SECONDS
    ) {
      return null;
    }
    return payload;
  } catch (err) {
    return null;
  }
};

const extractBearerToken = (req) => {
  const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!authHeader || typeof authHeader !== 'string') return null;
  if (!authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice(7).trim();
};

const extractActor = (req, res, next) => {
  try {
    const token = extractBearerToken(req);
    const payload = verifyToken(token);

    if (payload) {
      req.actor = {
        userId: payload.userId,
        username: payload.username,
        userType: payload.userType,
        store: payload.store,
        authenticated: true
      };
      return next();
    }

    const headerUsername = req.headers && req.headers['x-user-username'];
    const headerRole = req.headers && req.headers['x-user-role'];
    const headerStore = req.headers && req.headers['x-user-store'];

    if (headerUsername) {
      req.actor = {
        userId: null,
        username: String(headerUsername).trim(),
        userType: String(headerRole || 'unknown').trim(),
        store: String(headerStore || '').trim(),
        authenticated: false
      };
    } else {
      req.actor = null;
    }
  } catch (err) {
    req.actor = null;
  }

  return next();
};

const requireAuth = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);
    const payload = verifyToken(token);
    if (!payload) {
      return res.status(401).json({ error: 'Authentication required. Please log in again.' });
    }

    const user = await User.findById(payload.userId).select('username userType store');
    if (!user) {
      return res.status(401).json({ error: 'User account not found. Please log in again.' });
    }

    req.actor = {
      userId: String(user._id),
      username: user.username,
      userType: user.userType,
      store: user.store,
      authenticated: true
    };
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid authentication token.' });
  }
};

const requireAdmin = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);
    const payload = verifyToken(token);
    if (!payload) {
      return res.status(401).json({ error: 'Authentication required. Please log in again.' });
    }

    const user = await User.findById(payload.userId).select('username userType store');
    if (!user) {
      return res.status(401).json({ error: 'User account not found. Please log in again.' });
    }

    if (user.userType !== 'admin') {
      return res.status(403).json({ error: 'Admin access required.' });
    }

    req.actor = {
      userId: String(user._id),
      username: user.username,
      userType: user.userType,
      store: user.store,
      authenticated: true
    };
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid authentication token.' });
  }
};

module.exports = {
  signToken,
  verifyToken,
  extractActor,
  requireAuth,
  requireAdmin
};
