const mongoose = require('mongoose');

const creditPaymentAllocationSchema = new mongoose.Schema(
  {
    creditId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Credit',
      required: true
    },
    creditDate: {
      type: Date
    },
    appliedLRD: {
      type: Number,
      default: 0
    },
    appliedUSD: {
      type: Number,
      default: 0
    },
    previousStatus: {
      type: String,
      default: 'pending'
    },
    newStatus: {
      type: String,
      default: 'partial'
    },
    creditTotalLRD: {
      type: Number,
      default: 0
    },
    creditRemainingAfterLRD: {
      type: Number,
      default: 0
    },
    itemsSummary: {
      type: String,
      trim: true,
      default: ''
    }
  },
  { _id: false }
);

const creditPaymentSchema = new mongoose.Schema({
  receiptNumber: {
    type: String,
    trim: true,
    default: ''
  },
  store: {
    type: String,
    required: true,
    trim: true
  },
  creditorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Creditor',
    default: null
  },
  customerName: {
    type: String,
    required: true,
    trim: true
  },
  employeeId: {
    type: String,
    trim: true,
    default: ''
  },
  paymentScope: {
    type: String,
    enum: ['credit', 'balance'],
    default: 'credit'
  },
  currency: {
    type: String,
    enum: ['LRD', 'USD', 'BOTH'],
    required: true
  },
  amountReceivedLRD: {
    type: Number,
    default: 0
  },
  amountReceivedUSD: {
    type: Number,
    default: 0
  },
  amountAppliedLRD: {
    type: Number,
    default: 0
  },
  amountAppliedUSD: {
    type: Number,
    default: 0
  },
  change: {
    type: Number,
    default: 0
  },
  changeCurrency: {
    type: String,
    enum: ['LRD', 'USD'],
    default: 'LRD'
  },
  currencyRate: {
    type: Number,
    default: 197
  },
  balanceBeforeLRD: {
    type: Number,
    default: 0
  },
  balanceAfterLRD: {
    type: Number,
    default: 0
  },
  balanceBeforeUSD: {
    type: Number,
    default: 0
  },
  balanceAfterUSD: {
    type: Number,
    default: 0
  },
  allocations: [creditPaymentAllocationSchema],
  transactionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    default: null
  },
  recordedBy: {
    type: String,
    trim: true,
    default: ''
  },
  recordedByRole: {
    type: String,
    trim: true,
    default: ''
  },
  notes: {
    type: String,
    trim: true,
    default: ''
  },
  date: {
    type: Date,
    default: Date.now
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

creditPaymentSchema.index({ store: 1, date: -1 });
creditPaymentSchema.index({ store: 1, creditorId: 1, date: -1 });
creditPaymentSchema.index({ store: 1, employeeId: 1, date: -1 });
creditPaymentSchema.index({ transactionId: 1 });

const CreditPayment = mongoose.model('CreditPayment', creditPaymentSchema);

module.exports = CreditPayment;
