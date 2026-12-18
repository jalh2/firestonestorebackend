const Creditor = require('../models/Creditor');
const Credit = require('../models/Credit');

const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const round2 = (value) => Number((Number(value) || 0).toFixed(2));

/**
 * Resolve an existing Creditor for a credit sale, or create one if employeeId + customerName are provided.
 */
const resolveOrCreateCreditor = async ({ store, creditorId, customerName, employeeId }) => {
  if (!store) return null;

  const trimmedName = typeof customerName === 'string' ? customerName.trim() : '';
  const trimmedId = typeof employeeId === 'string' ? employeeId.trim() : '';

  if (creditorId) {
    const byObjId = await Creditor.findOne({ _id: creditorId, store });
    if (byObjId) return byObjId;
  }

  if (trimmedId) {
    const existingByEmpId = await Creditor.findOne({
      store,
      employeeId: { $regex: `^${escapeRegex(trimmedId)}$`, $options: 'i' }
    });
    if (existingByEmpId) return existingByEmpId;

    if (trimmedName) {
      const created = new Creditor({
        fullName: trimmedName,
        employeeId: trimmedId,
        store,
        creditBalanceLRD: 0,
        creditBalanceUSD: 0,
        totalCreditedLRD: 0,
        totalCreditedUSD: 0,
        totalPaidLRD: 0,
        creditCount: 0,
        unpaidCreditCount: 0
      });
      await created.save();
      return created;
    }
  }

  if (trimmedName) {
    const exactNameMatches = await Creditor.find({
      store,
      fullName: { $regex: `^${escapeRegex(trimmedName)}$`, $options: 'i' }
    }).limit(2);

    if (exactNameMatches.length === 1) {
      return exactNameMatches[0];
    }
  }

  return null;
};

/**
 * Recalculate a creditor's cumulative totals and current owing balance from all linked Credit records.
 */
const recalculateCreditorTotals = async (creditorId, fallbackRate = 197) => {
  if (!creditorId) return null;

  const creditor = await Creditor.findById(creditorId);
  if (!creditor) return null;

  const credits = await Credit.find({ creditorId: creditor._id, store: creditor.store });

  let totalCreditedLRD = 0;
  let totalCreditedUSD = 0;
  let totalPaidLRD = 0;
  let creditBalanceLRD = 0;
  let creditBalanceUSD = 0;
  let unpaidCreditCount = 0;

  for (const credit of credits) {
    const cTotalLRD = Number(credit.totalLRD) || 0;
    const cTotalUSD = Number(credit.totalUSD) || 0;
    const cPaidLRD = Number(credit.amountPaidLRD) || 0;

    totalCreditedLRD += cTotalLRD;
    totalCreditedUSD += cTotalUSD;
    totalPaidLRD += cPaidLRD;

    if (credit.status === 'pending' || credit.status === 'partial') {
      const remLRD = Math.max(0, cTotalLRD - cPaidLRD);
      let remUSD = 0;
      if (remLRD > 0) {
        if (cPaidLRD <= 0 && cTotalUSD > 0) {
          remUSD = cTotalUSD;
        } else if (cTotalLRD > 0 && cTotalUSD > 0) {
          remUSD = cTotalUSD * (remLRD / cTotalLRD);
        } else {
          const lastPayment = credit.payments && credit.payments[credit.payments.length - 1];
          const rate = (lastPayment && lastPayment.currencyRate) || fallbackRate || 197;
          remUSD = remLRD / rate;
        }
      }
      creditBalanceLRD += remLRD;
      creditBalanceUSD += remUSD;
      unpaidCreditCount += 1;
    }
  }

  creditor.totalCreditedLRD = round2(totalCreditedLRD);
  creditor.totalCreditedUSD = round2(totalCreditedUSD);
  creditor.totalPaidLRD = round2(totalPaidLRD);
  creditor.creditBalanceLRD = round2(creditBalanceLRD);
  creditor.creditBalanceUSD = round2(creditBalanceUSD);
  creditor.creditCount = credits.length;
  creditor.unpaidCreditCount = unpaidCreditCount;
  creditor.updatedAt = new Date();

  await creditor.save();
  return creditor;
};

module.exports = {
  escapeRegex,
  round2,
  resolveOrCreateCreditor,
  recalculateCreditorTotals
};
