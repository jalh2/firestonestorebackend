const mongoose = require('mongoose');

const AUDIT_CATEGORIES = [
  'AUTH',
  'INVENTORY',
  'SALES',
  'RETURNS',
  'CREDITS',
  'USERS',
  'SETTINGS',
  'SYNC',
  'SYSTEM'
];

const auditLogSchema = new mongoose.Schema({
  action: {
    type: String,
    required: true,
    trim: true,
    index: true
  },
  category: {
    type: String,
    enum: AUDIT_CATEGORIES,
    required: true,
    index: true
  },
  actor: {
    username: { type: String, default: 'system', trim: true },
    userType: { type: String, default: 'system', trim: true },
    store: { type: String, default: '', trim: true }
  },
  store: {
    type: String,
    default: '',
    trim: true,
    index: true
  },
  targetType: {
    type: String,
    default: '',
    trim: true
  },
  targetId: {
    type: String,
    default: '',
    trim: true
  },
  summary: {
    type: String,
    required: true,
    trim: true
  },
  details: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  status: {
    type: String,
    enum: ['SUCCESS', 'FAILURE'],
    default: 'SUCCESS',
    index: true
  },
  ipAddress: {
    type: String,
    default: ''
  },
  createdAt: {
    type: Date,
    default: Date.now,
    index: -1
  }
});

auditLogSchema.index({ store: 1, createdAt: -1 });
auditLogSchema.index({ category: 1, createdAt: -1 });
auditLogSchema.index({ 'actor.username': 1, createdAt: -1 });

const AuditLog = mongoose.model('AuditLog', auditLogSchema);

module.exports = AuditLog;
module.exports.AUDIT_CATEGORIES = AUDIT_CATEGORIES;
