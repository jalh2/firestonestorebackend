const mongoose = require('mongoose');

const creditorSchema = new mongoose.Schema({
  fullName: {
    type: String,
    required: true,
    trim: true
  },
  employeeId: {
    type: String,
    required: true,
    trim: true
  },
  store: {
    type: String,
    required: true,
    trim: true
  },
  creditBalanceLRD: {
    type: Number,
    default: 0
  },
  creditBalanceUSD: {
    type: Number,
    default: 0
  },
  totalCreditedLRD: {
    type: Number,
    default: 0
  },
  totalCreditedUSD: {
    type: Number,
    default: 0
  },
  totalPaidLRD: {
    type: Number,
    default: 0
  },
  creditCount: {
    type: Number,
    default: 0
  },
  unpaidCreditCount: {
    type: Number,
    default: 0
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
});

creditorSchema.index({ store: 1, employeeId: 1 }, { unique: true });
creditorSchema.index({ store: 1, fullName: 1 });

creditorSchema.pre('save', function(next) {
  this.updatedAt = new Date();
  next();
});

const Creditor = mongoose.model('Creditor', creditorSchema);

module.exports = Creditor;
