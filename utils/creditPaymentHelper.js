const Credit = require('../models/Credit');
const CreditPayment = require('../models/CreditPayment');
const { escapeRegex, round2 } = require('./creditorHelper');

const generateReceiptNumber = (idValue, dateValue = new Date()) => {
  const d = new Date(dateValue);
  const yyyy = Number.isNaN(d.getTime()) ? '0000' : String(d.getFullYear());
  const mm = Number.isNaN(d.getTime()) ? '00' : String(d.getMonth() + 1).padStart(2, '0');
  const dd = Number.isNaN(d.getTime()) ? '00' : String(d.getDate()).padStart(2, '0');
  const suffix = String(idValue || Math.random().toString(16).slice(2, 8))
    .slice(-6)
    .toUpperCase();
  return `CP-${yyyy}${mm}${dd}-${suffix}`;
};

const summarizeCreditItems = (productsSold = []) => {
  if (!Array.isArray(productsSold) || productsSold.length === 0) return '';
  return productsSold
    .map((item) => `${item.productName || 'Item'} x${item.quantity || 0}`)
    .join(', ');
};

const toDateBoundary = (value, isEnd = false) => {
  if (!value) return null;
  if (value instanceof Date) {
    const d = new Date(value.getTime());
    if (Number.isNaN(d.getTime())) return null;
    if (isEnd) d.setHours(23, 59, 59, 999);
    else d.setHours(0, 0, 0, 0);
    return d;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  if (isEnd) d.setHours(23, 59, 59, 999);
  else d.setHours(0, 0, 0, 0);
  return d;
};

/**
 * Fetch CreditPayment records plus any legacy embedded Credit.payments that do not yet
 * have a corresponding CreditPayment document. Legacy payments sharing the same transaction ID
 * are grouped into a single payment record so consolidated payments are never duplicated.
 */
const fetchCombinedCreditPayments = async ({
  store,
  allStores = false,
  creditorId = null,
  employeeId = '',
  startDate = null,
  endDate = null
} = {}) => {
  const start = toDateBoundary(startDate, false);
  const end = toDateBoundary(endDate, true);

  const paymentQuery = {};
  if (!allStores && store) {
    paymentQuery.store = store;
  }
  if (creditorId) {
    paymentQuery.creditorId = creditorId;
  }
  if (employeeId && String(employeeId).trim()) {
    paymentQuery.employeeId = { $regex: escapeRegex(String(employeeId).trim()), $options: 'i' };
  }
  if (start || end) {
    paymentQuery.date = {};
    if (start) paymentQuery.date.$gte = start;
    if (end) paymentQuery.date.$lte = end;
  }

  const modernPayments = await CreditPayment.find(paymentQuery).sort({ date: -1 }).lean();

  // Track transactionIds already represented in CreditPayment (including outside date filter if needed,
  // but checking modernPayments + any CreditPayment in scope guarantees no double-count)
  const txQuery = {};
  if (!allStores && store) txQuery.store = store;
  if (creditorId) txQuery.creditorId = creditorId;
  const allRecordedTxIds = await CreditPayment.distinct('transactionId', txQuery);
  const recordedTxSet = new Set(
    allRecordedTxIds.filter(Boolean).map((id) => String(id))
  );

  // Pull credits with embedded payments to capture any historical (pre-CreditPayment) payments
  const creditQuery = { 'payments.0': { $exists: true } };
  if (!allStores && store) {
    creditQuery.store = store;
  }
  if (creditorId) {
    creditQuery.creditorId = creditorId;
  }
  if (employeeId && String(employeeId).trim()) {
    creditQuery.employeeId = { $regex: escapeRegex(String(employeeId).trim()), $options: 'i' };
  }

  const creditsWithPayments = await Credit.find(creditQuery).lean();
  const legacyGroups = new Map();

  for (const credit of creditsWithPayments) {
    if (!Array.isArray(credit.payments) || credit.payments.length === 0) continue;

    credit.payments.forEach((p, idx) => {
      const txId = p.transaction ? String(p.transaction) : '';
      if (txId && recordedTxSet.has(txId)) {
        return; // Already stored in CreditPayment collection
      }

      const payDate = p.date ? new Date(p.date) : new Date(credit.paidAt || credit.date || credit.createdAt);
      if (start && payDate < start) return;
      if (end && payDate > end) return;

      const rate = Number(p.currencyRate) || 197;
      const amtLRD = Number(p.amountLRD) || 0;
      const amtUSD = Number(p.amountUSD) || 0;
      const changeVal = Number(p.change) || 0;
      const changeCurr = p.changeCurrency || (p.currency === 'USD' ? 'USD' : 'LRD');
      const changeInLRD = changeCurr === 'USD' ? changeVal * rate : changeVal;
      const grossLRD = amtLRD + amtUSD * rate;
      const netAppliedLRD = Math.max(0, round2(grossLRD - changeInLRD));
      const netAppliedUSD = round2(netAppliedLRD / rate);

      const groupKey = txId ? `tx_${txId}` : `legacy_${String(credit._id)}_${idx}`;
      const allocationEntry = {
        creditId: credit._id,
        creditDate: credit.date,
        appliedLRD: netAppliedLRD,
        appliedUSD: netAppliedUSD,
        previousStatus: 'pending',
        newStatus: credit.status || 'partial',
        creditTotalLRD: Number(credit.totalLRD) || 0,
        creditRemainingAfterLRD: Math.max(0, round2((Number(credit.totalLRD) || 0) - (Number(credit.amountPaidLRD) || 0))),
        itemsSummary: summarizeCreditItems(credit.productsSold)
      };

      if (!legacyGroups.has(groupKey)) {
        legacyGroups.set(groupKey, {
          _id: p._id || `${String(credit._id)}_${idx}`,
          receiptNumber: generateReceiptNumber(txId || p._id || credit._id, payDate),
          store: credit.store,
          creditorId: credit.creditorId || null,
          customerName: credit.customerName,
          employeeId: credit.employeeId || '',
          paymentScope: 'credit',
          currency: p.currency || 'LRD',
          amountReceivedLRD: round2(amtLRD),
          amountReceivedUSD: round2(amtUSD),
          amountAppliedLRD: netAppliedLRD,
          amountAppliedUSD: netAppliedUSD,
          change: round2(changeVal),
          changeCurrency: changeCurr,
          currencyRate: rate,
          balanceBeforeLRD: null,
          balanceAfterLRD: null,
          balanceBeforeUSD: null,
          balanceAfterUSD: null,
          allocations: [allocationEntry],
          transactionId: p.transaction || null,
          recordedBy: '',
          recordedByRole: '',
          date: payDate,
          isLegacy: true
        });
      } else {
        const existing = legacyGroups.get(groupKey);
        existing.paymentScope = 'balance';
        existing.amountReceivedLRD = round2(existing.amountReceivedLRD + amtLRD);
        existing.amountReceivedUSD = round2(existing.amountReceivedUSD + amtUSD);
        existing.amountAppliedLRD = round2(existing.amountAppliedLRD + netAppliedLRD);
        existing.amountAppliedUSD = round2(existing.amountAppliedUSD + netAppliedUSD);
        existing.change = round2(existing.change + changeVal);
        existing.allocations.push(allocationEntry);
      }
    });
  }

  const normalizedModern = modernPayments.map((p) => ({
    ...p,
    receiptNumber: p.receiptNumber || generateReceiptNumber(p._id, p.date),
    isLegacy: false
  }));

  const combined = [...normalizedModern, ...Array.from(legacyGroups.values())].sort(
    (a, b) => new Date(b.date) - new Date(a.date)
  );

  const summary = combined.reduce(
    (acc, p) => {
      acc.count += 1;
      acc.totalAppliedLRD = round2(acc.totalAppliedLRD + (Number(p.amountAppliedLRD) || 0));
      acc.totalAppliedUSD = round2(acc.totalAppliedUSD + (Number(p.amountAppliedUSD) || 0));
      acc.totalReceivedLRD = round2(acc.totalReceivedLRD + (Number(p.amountReceivedLRD) || 0));
      acc.totalReceivedUSD = round2(acc.totalReceivedUSD + (Number(p.amountReceivedUSD) || 0));
      return acc;
    },
    {
      count: 0,
      totalAppliedLRD: 0,
      totalAppliedUSD: 0,
      totalReceivedLRD: 0,
      totalReceivedUSD: 0
    }
  );

  return { payments: combined, summary };
};

module.exports = {
  generateReceiptNumber,
  summarizeCreditItems,
  toDateBoundary,
  fetchCombinedCreditPayments
};
