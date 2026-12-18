const AuditLog = require('../models/AuditLog');
const { AUDIT_CATEGORIES } = require('../models/AuditLog');
const { logAction } = require('../utils/auditLogger');

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CLIENT_EVENT_ALLOWLIST = {
  INVENTORY_EXPORT_EXCEL: { category: 'INVENTORY', defaultSummary: 'Exported inventory to Excel' },
  INVENTORY_PRINT: { category: 'INVENTORY', defaultSummary: 'Printed inventory sheet' },
  REPORT_PRINT: { category: 'SALES', defaultSummary: 'Printed sales/store report' },
  SALES_PRINT: { category: 'SALES', defaultSummary: 'Printed sales list/history' },
  CREDITS_PRINT: { category: 'CREDITS', defaultSummary: 'Printed credits record' },
  RETURNS_PRINT: { category: 'RETURNS', defaultSummary: 'Printed returns record' },
  LOGS_PRINT: { category: 'SYSTEM', defaultSummary: 'Printed audit logs' }
};

const parseDateBoundary = (value, isEnd = false) => {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  // Handle YYYY-MM-DD cleanly in local/UTC boundary
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    return isEnd
      ? new Date(y, m - 1, d, 23, 59, 59, 999)
      : new Date(y, m - 1, d, 0, 0, 0, 0);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  if (isEnd) {
    parsed.setHours(23, 59, 59, 999);
  }
  return parsed;
};

const getAuditLogs = async (req, res) => {
  try {
    const isAll = req.query.all === 'true';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const requestedLimit = parseInt(req.query.limit, 10) || 50;
    const limit = isAll ? 5000 : Math.min(200, Math.max(1, requestedLimit));
    const skip = isAll ? 0 : (page - 1) * limit;

    const {
      store,
      category,
      action,
      username,
      status,
      startDate,
      endDate,
      search
    } = req.query;

    const query = {};

    if (store && store !== 'all') {
      query.store = String(store).trim();
    }

    if (category && category !== 'all') {
      query.category = String(category).trim().toUpperCase();
    }

    if (action && action !== 'all') {
      query.action = String(action).trim();
    }

    if (username && username !== 'all') {
      query['actor.username'] = String(username).trim();
    }

    if (status && status !== 'all' && ['SUCCESS', 'FAILURE'].includes(String(status).toUpperCase())) {
      query.status = String(status).toUpperCase();
    }

    const start = parseDateBoundary(startDate, false);
    const end = parseDateBoundary(endDate, true);
    if (start || end) {
      query.createdAt = {};
      if (start) query.createdAt.$gte = start;
      if (end) query.createdAt.$lte = end;
    }

    if (search && String(search).trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
      query.$or = [
        { summary: rx },
        { action: rx },
        { targetId: rx },
        { targetType: rx },
        { 'actor.username': rx },
        { store: rx }
      ];
    }

    const [totalItems, logs] = await Promise.all([
      AuditLog.countDocuments(query),
      AuditLog.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const totalPages = isAll ? 1 : Math.max(1, Math.ceil(totalItems / limit));

    res.json({
      logs,
      pagination: {
        currentPage: isAll ? 1 : page,
        totalPages,
        totalItems,
        limit,
        hasNextPage: !isAll && page < totalPages,
        hasPrevPage: !isAll && page > 1
      }
    });
  } catch (error) {
    console.error('Error fetching audit logs:', error);
    res.status(500).json({ error: error.message });
  }
};

const getAuditLogMeta = async (req, res) => {
  try {
    const [actions, usedCategories, usernames, stores] = await Promise.all([
      AuditLog.distinct('action'),
      AuditLog.distinct('category'),
      AuditLog.distinct('actor.username'),
      AuditLog.distinct('store')
    ]);

    const cleanSort = (arr) =>
      (arr || [])
        .map((v) => (v == null ? '' : String(v).trim()))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));

    res.json({
      actions: cleanSort(actions),
      categories: Array.from(new Set([...AUDIT_CATEGORIES, ...cleanSort(usedCategories)])),
      usernames: cleanSort(usernames),
      stores: cleanSort(stores)
    });
  } catch (error) {
    console.error('Error fetching audit log metadata:', error);
    res.status(500).json({ error: error.message });
  }
};

const createClientEventLog = async (req, res) => {
  try {
    const { action, summary, targetType, targetId, details, store } = req.body || {};
    const config = CLIENT_EVENT_ALLOWLIST[action];
    if (!config) {
      return res.status(400).json({
        error: `Unsupported client event action "${action || ''}"`
      });
    }

    const entry = await logAction({
      req,
      action,
      category: config.category,
      store: store || req.actor?.store || '',
      targetType: targetType || 'ClientAction',
      targetId: targetId || '',
      summary: summary || config.defaultSummary,
      details: details || null,
      status: 'SUCCESS'
    });

    res.status(201).json({ logged: true, id: entry?._id || null });
  } catch (error) {
    console.error('Error logging client event:', error);
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  getAuditLogs,
  getAuditLogMeta,
  createClientEventLog,
  CLIENT_EVENT_ALLOWLIST
};
