const AuditLog = require('../models/AuditLog');

const extractClientIp = (req) => {
  if (!req) return '';
  const forwarded = req.headers && req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || (req.socket && req.socket.remoteAddress) || '';
};

const computeFieldDiff = (beforeObj = {}, afterObj = {}, fields = []) => {
  const diff = {};
  for (const field of fields) {
    const beforeVal = beforeObj ? beforeObj[field] : undefined;
    const afterVal = afterObj ? afterObj[field] : undefined;
    const beforeNorm = beforeVal === undefined || beforeVal === null ? '' : String(beforeVal);
    const afterNorm = afterVal === undefined || afterVal === null ? '' : String(afterVal);
    if (beforeNorm !== afterNorm) {
      diff[field] = {
        before: beforeVal !== undefined ? beforeVal : null,
        after: afterVal !== undefined ? afterVal : null
      };
    }
  }
  return diff;
};

const logAction = async ({
  req = null,
  action,
  category,
  store,
  targetType = '',
  targetId = '',
  summary,
  details = null,
  status = 'SUCCESS',
  actorOverride = null
}) => {
  try {
    const resolvedActor = actorOverride || (req && req.actor) || {
      username: 'system',
      userType: 'system',
      store: store || ''
    };

    const resolvedStore =
      store !== undefined && store !== null && store !== ''
        ? String(store)
        : (resolvedActor.store ||
            (req && req.body && req.body.store) ||
            (req && req.query && req.query.store) ||
            '');

    const entry = await AuditLog.create({
      action: String(action || 'UNKNOWN_ACTION'),
      category: category || 'SYSTEM',
      actor: {
        username: String(resolvedActor.username || 'system'),
        userType: String(resolvedActor.userType || 'system'),
        store: String(resolvedActor.store || resolvedStore || '')
      },
      store: String(resolvedStore || ''),
      targetType: String(targetType || ''),
      targetId: targetId !== undefined && targetId !== null ? String(targetId) : '',
      summary: String(summary || action || 'System action'),
      details: details !== undefined ? details : null,
      status: status === 'FAILURE' ? 'FAILURE' : 'SUCCESS',
      ipAddress: extractClientIp(req)
    });

    return entry;
  } catch (error) {
    console.error('AuditLog write failed (non-blocking):', error.message);
    return null;
  }
};

module.exports = {
  logAction,
  computeFieldDiff,
  extractClientIp
};
