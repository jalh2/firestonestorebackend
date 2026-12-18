const mongoose = require('mongoose');

const creditSchema = new mongoose.Schema({
  date: { type: Date, default: Date.now },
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
  creditorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Creditor',
    default: null
  },
  store: {
    type: String,
    required: true,
    trim: true
  },
  status: {
    type: String,
    enum: ['pending', 'partial', 'paid'],
    default: 'pending'
  },
  preferredCurrency: {
    type: String,
    enum: ['LRD', 'USD'],
    default: 'LRD'
  },
  productsSold: [{
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String, required: true }, 
    quantity: { type: Number, required: true },
    priceAtSale: { 
      USD: { type: Number, required: true },
      LRD: { type: Number, required: true }
    }
  }],
  totalLRD: { 
    type: Number, 
    default: 0
  },
  totalUSD: { 
    type: Number, 
    default: 0
  },
  amountPaidLRD: {
    type: Number,
    default: 0
  },
  payments: [{
    amountLRD: { type: Number, default: 0 },
    amountUSD: { type: Number, default: 0 },
    currency: { type: String, enum: ['LRD', 'USD', 'BOTH'] },
    change: { type: Number, default: 0 },
    changeCurrency: { type: String, enum: ['LRD', 'USD'] },
    currencyRate: { type: Number },
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
    date: { type: Date, default: Date.now }
  }],
  paidAt: { 
    type: Date
  },
  paymentTransaction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction'
  },
  createdAt: { type: Date, default: Date.now },
  transactionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    required: true
  }
});

// Create index for store, customerName and date for efficient querying
creditSchema.index({ store: 1, customerName: 1, date: -1 });
creditSchema.index({ store: 1, status: 1 });
creditSchema.index({ store: 1, creditorId: 1, date: -1 });
creditSchema.index({ store: 1, employeeId: 1, date: -1 });

const Credit = mongoose.model('Credit', creditSchema);

module.exports = Credit;
