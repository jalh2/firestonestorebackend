const express = require('express');
const router = express.Router();
const {
  getAuditLogs,
  getAuditLogMeta,
  createClientEventLog
} = require('../controllers/auditLogController');
const { requireAdmin, requireAuth } = require('../middleware/authMiddleware');

// Admin-only audit log endpoints
router.get('/', requireAdmin, getAuditLogs);
router.get('/meta', requireAdmin, getAuditLogMeta);

// Authenticated client-side allowlisted event logging (print / Excel export)
router.post('/client-event', requireAuth, createClientEventLog);

module.exports = router;
