const Credit = require('../models/Credit');
const Creditor = require('../models/Creditor');
const CreditPayment = require('../models/CreditPayment');
const Product = require('../models/Product');
const Transaction = require('../models/Transaction');
const { logAction } = require('../utils/auditLogger');
const {
  escapeRegex,
  round2,
  resolveOrCreateCreditor,
  recalculateCreditorTotals
} = require('../utils/creditorHelper');
const {
  generateReceiptNumber,
  summarizeCreditItems,
  fetchCombinedCreditPayments
} = require('../utils/creditPaymentHelper');

// Create / register a new employee creditor initialized with 0 balance
const createCreditor = async (req, res) => {
  try {
    const { fullName, employeeId, store } = req.body;

    if (!store || !String(store).trim()) {
      return res.status(400).json({ error: 'Store is required' });
    }
    if (!fullName || !String(fullName).trim()) {
      return res.status(400).json({ error: 'Employee full name is required' });
    }
    if (!employeeId || !String(employeeId).trim()) {
      return res.status(400).json({ error: 'Employee ID # is required' });
    }

    const trimmedStore = String(store).trim();
    const trimmedName = String(fullName).trim();
    const trimmedId = String(employeeId).trim();

    // Enforce unique employeeId per store (case-insensitive)
    const existing = await Creditor.findOne({
      store: trimmedStore,
      employeeId: { $regex: `^${escapeRegex(trimmedId)}$`, $options: 'i' }
    });

    if (existing) {
      return res.status(409).json({
        error: `An employee with ID # "${trimmedId}" already exists (${existing.fullName}).`
      });
    }

    const creditor = new Creditor({
      fullName: trimmedName,
      employeeId: trimmedId,
      store: trimmedStore,
      creditBalanceLRD: 0,
      creditBalanceUSD: 0,
      totalCreditedLRD: 0,
      totalCreditedUSD: 0,
      totalPaidLRD: 0,
      creditCount: 0,
      unpaidCreditCount: 0
    });

    await creditor.save();

    await logAction({
      req,
      action: 'CREDITOR_CREATE',
      category: 'CREDITS',
      store: trimmedStore,
      targetType: 'Creditor',
      targetId: creditor._id,
      summary: `Registered employee "${trimmedName}" (ID #: ${trimmedId}) with initial credit balance 0`,
      details: {
        creditorId: String(creditor._id),
        fullName: trimmedName,
        employeeId: trimmedId
      }
    });

    res.status(201).json(creditor);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'An employee with this ID # already exists in this store.' });
    }
    console.error('Error creating creditor:', error);
    res.status(400).json({ error: error.message });
  }
};

// Bulk create / register employees from Excel upload (initialized with 0 credit balance)
const bulkCreateCreditors = async (req, res) => {
  try {
    const { store, employees, duplicateStrategy = 'skip' } = req.body;

    if (!store || !String(store).trim()) {
      return res.status(400).json({ error: 'Store is required' });
    }

    if (!Array.isArray(employees) || employees.length === 0) {
      return res.status(400).json({ error: 'At least one employee row is required' });
    }

    const trimmedStore = String(store).trim();
    const existingCreditors = await Creditor.find({ store: trimmedStore });
    const existingById = new Map();
    for (const c of existingCreditors) {
      existingById.set(String(c.employeeId || '').trim().toLowerCase(), c);
    }

    const seenInBatch = new Set();
    const toInsert = [];
    const toUpdate = [];
    let skipped = 0;
    let errors = 0;
    const issues = [];

    employees.forEach((raw, idx) => {
      const rowNum = raw && raw.rowNumber ? raw.rowNumber : idx + 2;
      const fullName = raw && raw.fullName !== undefined && raw.fullName !== null ? String(raw.fullName).trim() : '';
      const employeeId = raw && raw.employeeId !== undefined && raw.employeeId !== null ? String(raw.employeeId).trim() : '';

      if (!fullName || !employeeId) {
        errors += 1;
        issues.push(`Row ${rowNum}: Missing ${!fullName && !employeeId ? 'Full Name and ID #' : !fullName ? 'Full Name' : 'ID #'}`);
        return;
      }

      const normalizedId = employeeId.toLowerCase();

      if (seenInBatch.has(normalizedId)) {
        skipped += 1;
        issues.push(`Row ${rowNum}: Duplicate ID # "${employeeId}" within uploaded file (skipped)`);
        return;
      }
      seenInBatch.add(normalizedId);

      const existing = existingById.get(normalizedId);
      if (existing) {
        if (duplicateStrategy === 'update_name') {
          if (existing.fullName !== fullName) {
            toUpdate.push({
              updateOne: {
                filter: { _id: existing._id },
                update: { $set: { fullName, updatedAt: new Date() } }
              }
            });
          } else {
            skipped += 1;
          }
        } else {
          skipped += 1;
          issues.push(`Row ${rowNum}: ID # "${employeeId}" already exists (${existing.fullName}) — skipped`);
        }
        return;
      }

      toInsert.push({
        fullName,
        employeeId,
        store: trimmedStore,
        creditBalanceLRD: 0,
        creditBalanceUSD: 0,
        totalCreditedLRD: 0,
        totalCreditedUSD: 0,
        totalPaidLRD: 0,
        creditCount: 0,
        unpaidCreditCount: 0
      });
    });

    let created = 0;
    if (toInsert.length > 0) {
      try {
        const insertedDocs = await Creditor.insertMany(toInsert, { ordered: false });
        created = insertedDocs.length;
      } catch (insertErr) {
        if (insertErr.insertedDocs) {
          created = insertErr.insertedDocs.length;
        }
        if (Array.isArray(insertErr.writeErrors)) {
          for (const we of insertErr.writeErrors) {
            if (we.code === 11000) {
              skipped += 1;
              issues.push(`Duplicate ID # skipped during insert`);
            } else {
              errors += 1;
              issues.push(we.errmsg || 'Write error during bulk insert');
            }
          }
        } else if (created === 0) {
          throw insertErr;
        }
      }
    }

    let updated = 0;
    if (toUpdate.length > 0) {
      const bulkResult = await Creditor.bulkWrite(toUpdate, { ordered: false });
      updated = bulkResult.modifiedCount || 0;
    }

    await logAction({
      req,
      action: 'CREDITOR_BULK_UPLOAD',
      category: 'CREDITS',
      store: trimmedStore,
      targetType: 'Creditor',
      summary: `Bulk uploaded employees: ${created} created (balance 0), ${updated} updated, ${skipped} skipped, ${errors} error(s)`,
      details: {
        totalRows: employees.length,
        created,
        updated,
        skipped,
        errors,
        duplicateStrategy
      }
    });

    res.status(200).json({
      created,
      updated,
      skipped,
      errors,
      totalProcessed: employees.length,
      issues: issues.slice(0, 100)
    });
  } catch (error) {
    console.error('Error in bulkCreateCreditors:', error);
    res.status(500).json({ error: error.message || 'Failed to bulk upload employees' });
  }
};

// Get all registered creditors for a store (with optional substring search)
const getCreditors = async (req, res) => {
  try {
    const { store, search, field } = req.query;
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const query = { store };
    const q = typeof search === 'string' ? search.trim() : '';

    if (q) {
      const regex = new RegExp(escapeRegex(q), 'i'); // Unanchored: matches ANY part of string
      if (field === 'name' || field === 'fullName') {
        query.fullName = regex;
      } else if (field === 'id' || field === 'employeeId') {
        query.employeeId = regex;
      } else {
        query.$or = [{ fullName: regex }, { employeeId: regex }];
      }
    }

    const creditors = await Creditor.find(query).sort({ fullName: 1 });
    res.json(creditors);
  } catch (error) {
    console.error('Error fetching creditors:', error);
    res.status(500).json({ error: error.message });
  }
};

// Substring autosuggest search for creditors (matches anywhere in name or ID #)
const searchCreditors = async (req, res) => {
  try {
    const { store, q = '', field = 'all', limit = 15 } = req.query;
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const trimmedQuery = String(q).trim();
    const maxResults = Math.min(Math.max(parseInt(limit, 10) || 15, 1), 50);

    const query = { store };
    if (trimmedQuery) {
      const regex = new RegExp(escapeRegex(trimmedQuery), 'i'); // Matches any part of string
      if (field === 'name' || field === 'fullName') {
        query.fullName = regex;
      } else if (field === 'id' || field === 'employeeId') {
        query.employeeId = regex;
      } else {
        query.$or = [{ fullName: regex }, { employeeId: regex }];
      }
    }

    const creditors = await Creditor.find(query)
      .sort({ fullName: 1 })
      .limit(maxResults);

    res.json(creditors);
  } catch (error) {
    console.error('Error searching creditors:', error);
    res.status(500).json({ error: error.message });
  }
};

// Get a specific creditor with synced totals and their credit transactions
const getCreditorById = async (req, res) => {
  try {
    const { creditorId } = req.params;
    const { store, status, startDate, endDate } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const existing = await Creditor.findOne({ _id: creditorId, store });
    if (!existing) {
      return res.status(404).json({ error: 'Creditor not found' });
    }

    // Ensure totals are always accurate
    const creditor = await recalculateCreditorTotals(existing._id);

    const creditQuery = { store, creditorId: creditor._id };
    if (status && ['pending', 'partial', 'paid'].includes(status)) {
      creditQuery.status = status;
    } else if (status === 'unpaid') {
      creditQuery.status = { $in: ['pending', 'partial'] };
    }

    if (startDate || endDate) {
      creditQuery.date = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        creditQuery.date.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        creditQuery.date.$lte = end;
      }
    }

    const credits = await Credit.find(creditQuery).sort({ date: -1 });
    const { payments, summary: paymentSummary } = await fetchCombinedCreditPayments({
      store,
      creditorId: creditor._id,
      startDate,
      endDate
    });

    res.json({
      creditor,
      credits,
      payments,
      paymentSummary
    });
  } catch (error) {
    console.error('Error fetching creditor details:', error);
    res.status(500).json({ error: error.message });
  }
};

// Get credit payments (for store, allStores, or a specific creditor / employee)
const getCreditPayments = async (req, res) => {
  try {
    const { store, allStores, creditorId, employeeId, startDate, endDate } = req.query;
    const isAllStores = allStores === 'true';

    if (!isAllStores && !store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const result = await fetchCombinedCreditPayments({
      store,
      allStores: isAllStores,
      creditorId: creditorId || null,
      employeeId: employeeId || '',
      startDate: startDate || null,
      endDate: endDate || null
    });

    res.json(result);
  } catch (error) {
    console.error('Error fetching credit payments:', error);
    res.status(500).json({ error: error.message });
  }
};

// Pay towards a creditor's consolidated balance (applies FIFO across unpaid credits)
const payCreditorBalance = async (req, res) => {
  try {
    const { creditorId } = req.params;
    const {
      currency,
      store,
      amountReceivedLRD,
      amountReceivedUSD,
      change,
      changeCurrency,
      currencyRate,
      cashierName,
      cashierId,
      notes
    } = req.body;

    if (!store) {
      return res.status(400).json({ error: 'Store is required' });
    }

    const creditor = await Creditor.findOne({ _id: creditorId, store });
    if (!creditor) {
      return res.status(404).json({ error: 'Creditor not found' });
    }

    const unpaidCredits = await Credit.find({
      store,
      creditorId: creditor._id,
      status: { $in: ['pending', 'partial'] }
    }).sort({ date: 1 });

    if (unpaidCredits.length === 0) {
      return res.status(400).json({ error: 'This creditor has no unpaid credit balance.' });
    }

    const EXCHANGE_RATE = Number(currencyRate) || 197;

    // Validate payment information based on currency
    if (currency === 'LRD') {
      if (typeof amountReceivedLRD !== 'number' || amountReceivedLRD <= 0) {
        return res.status(400).json({ error: 'Amount received in LRD must be greater than zero' });
      }
    } else if (currency === 'USD') {
      if (typeof amountReceivedUSD !== 'number' || amountReceivedUSD <= 0) {
        return res.status(400).json({ error: 'Amount received in USD must be greater than zero' });
      }
    } else if (currency === 'BOTH') {
      if (typeof amountReceivedLRD !== 'number' || typeof amountReceivedUSD !== 'number') {
        return res.status(400).json({ error: 'Both LRD and USD amounts must be provided for split payment' });
      }
      if (amountReceivedLRD <= 0 && amountReceivedUSD <= 0) {
        return res.status(400).json({ error: 'Payment amount must be greater than zero' });
      }
    } else {
      return res.status(400).json({ error: 'Invalid payment currency' });
    }

    const totalRemainingLRD = unpaidCredits.reduce(
      (sum, c) => sum + Math.max(0, (Number(c.totalLRD) || 0) - (Number(c.amountPaidLRD) || 0)),
      0
    );
    const balanceBeforeLRD = round2(totalRemainingLRD);
    const balanceBeforeUSD = round2(balanceBeforeLRD / EXCHANGE_RATE);

    const paymentValueLRD = (amountReceivedLRD || 0) + ((amountReceivedUSD || 0) * EXCHANGE_RATE);
    const totalAppliedLRD = round2(Math.min(paymentValueLRD, totalRemainingLRD));
    const totalAppliedUSD = round2(totalAppliedLRD / EXCHANGE_RATE);

    // Determine which credits are touched and collect productsSold for transaction record
    let budgetLRD = totalAppliedLRD;
    const allocations = [];
    const affectedProducts = [];

    for (const credit of unpaidCredits) {
      if (budgetLRD <= 0.001) break;
      const creditRemaining = Math.max(0, (Number(credit.totalLRD) || 0) - (Number(credit.amountPaidLRD) || 0));
      if (creditRemaining <= 0.001) continue;

      const applied = round2(Math.min(budgetLRD, creditRemaining));
      const isCreditPaidInFull = applied >= creditRemaining - 0.001;
      const previousStatus = credit.status || 'pending';
      allocations.push({ credit, applied, isCreditPaidInFull, previousStatus });
      if (Array.isArray(credit.productsSold)) {
        affectedProducts.push(...credit.productsSold);
      }
      budgetLRD = Math.max(0, budgetLRD - applied);
    }

    const recordedBy = cashierName || req.actor?.username || '';
    const recordedByRole = req.actor?.userType || '';
    const paymentDate = new Date();
    const resolvedChangeCurrency = currency === 'BOTH' ? (changeCurrency || 'LRD') : currency;

    const transaction = new Transaction({
      productsSold: affectedProducts,
      currency,
      store,
      customerName: creditor.fullName,
      employeeId: creditor.employeeId,
      creditorId: creditor._id,
      amountReceivedLRD: currency === 'USD' ? 0 : amountReceivedLRD,
      amountReceivedUSD: currency === 'LRD' ? 0 : amountReceivedUSD,
      change: change || 0,
      changeCurrency: resolvedChangeCurrency,
      totalLRD: totalAppliedLRD,
      totalUSD: totalAppliedUSD,
      cashierId: cashierId || undefined,
      cashierName: recordedBy || undefined,
      date: paymentDate,
      type: 'sale'
    });

    await transaction.save();

    const updatedCredits = [];
    const paymentAllocations = [];
    for (const { credit, applied, isCreditPaidInFull, previousStatus } of allocations) {
      const shareRatio = totalAppliedLRD > 0 ? applied / totalAppliedLRD : 0;
      credit.payments.push({
        amountLRD: currency === 'USD' ? 0 : round2((amountReceivedLRD || 0) * shareRatio),
        amountUSD: currency === 'LRD' ? 0 : round2((amountReceivedUSD || 0) * shareRatio),
        currency,
        change: 0,
        changeCurrency: resolvedChangeCurrency,
        currencyRate: EXCHANGE_RATE,
        transaction: transaction._id,
        date: paymentDate
      });

      credit.amountPaidLRD = round2((Number(credit.amountPaidLRD) || 0) + applied);
      if (isCreditPaidInFull) {
        credit.status = 'paid';
        credit.paidAt = paymentDate;
        credit.paymentTransaction = transaction._id;
      } else {
        credit.status = 'partial';
      }

      await credit.save();
      updatedCredits.push(credit);

      paymentAllocations.push({
        creditId: credit._id,
        creditDate: credit.date,
        appliedLRD: applied,
        appliedUSD: round2(applied / EXCHANGE_RATE),
        previousStatus,
        newStatus: credit.status,
        creditTotalLRD: round2(credit.totalLRD),
        creditRemainingAfterLRD: Math.max(0, round2((Number(credit.totalLRD) || 0) - (Number(credit.amountPaidLRD) || 0))),
        itemsSummary: summarizeCreditItems(credit.productsSold)
      });
    }

    const updatedCreditor = await recalculateCreditorTotals(creditor._id, EXCHANGE_RATE);
    const balanceAfterLRD = round2(updatedCreditor ? updatedCreditor.creditBalanceLRD : Math.max(0, balanceBeforeLRD - totalAppliedLRD));
    const balanceAfterUSD = round2(updatedCreditor ? updatedCreditor.creditBalanceUSD : balanceAfterLRD / EXCHANGE_RATE);

    const creditPayment = new CreditPayment({
      store,
      creditorId: creditor._id,
      customerName: creditor.fullName,
      employeeId: creditor.employeeId,
      paymentScope: 'balance',
      currency,
      amountReceivedLRD: currency === 'USD' ? 0 : round2(amountReceivedLRD || 0),
      amountReceivedUSD: currency === 'LRD' ? 0 : round2(amountReceivedUSD || 0),
      amountAppliedLRD: totalAppliedLRD,
      amountAppliedUSD: totalAppliedUSD,
      change: round2(change || 0),
      changeCurrency: resolvedChangeCurrency,
      currencyRate: EXCHANGE_RATE,
      balanceBeforeLRD,
      balanceAfterLRD,
      balanceBeforeUSD,
      balanceAfterUSD,
      allocations: paymentAllocations,
      transactionId: transaction._id,
      recordedBy,
      recordedByRole,
      notes: typeof notes === 'string' ? notes.trim() : '',
      date: paymentDate
    });
    creditPayment.receiptNumber = generateReceiptNumber(creditPayment._id, paymentDate);
    await creditPayment.save();

    await logAction({
      req,
      action: 'CREDIT_BALANCE_PAYMENT',
      category: 'CREDITS',
      store,
      targetType: 'Creditor',
      targetId: creditor._id,
      summary: `Recorded ${currency} consolidated credit payment (${creditPayment.receiptNumber}) for "${creditor.fullName}" (ID #: ${creditor.employeeId}) across ${updatedCredits.length} credit(s) — Remaining: LRD ${Number(updatedCreditor.creditBalanceLRD || 0).toFixed(2)}`,
      details: {
        creditorId: String(creditor._id),
        paymentId: String(creditPayment._id),
        receiptNumber: creditPayment.receiptNumber,
        transactionId: String(transaction._id),
        customerName: creditor.fullName,
        employeeId: creditor.employeeId,
        currency,
        amountReceivedLRD: amountReceivedLRD || 0,
        amountReceivedUSD: amountReceivedUSD || 0,
        appliedLRD: totalAppliedLRD,
        affectedCreditIds: updatedCredits.map((c) => String(c._id)),
        newBalanceLRD: updatedCreditor.creditBalanceLRD
      }
    });

    res.status(200).json({
      creditor: updatedCreditor,
      transaction,
      updatedCredits,
      payment: creditPayment
    });
  } catch (error) {
    console.error('Creditor balance payment error:', error);
    res.status(400).json({ error: error.message });
  }
};

// Create a new credit transaction
const createCredit = async (req, res) => {
  console.log('[DEBUG] createCredit: Received request to /api/credits');
  console.log('[DEBUG] createCredit: Request body:', JSON.stringify(req.body, null, 2));
  try {
    const {
      productsSold,
      store,
      customerName,
      employeeId,
      creditorId,
      totalLRD,
      totalUSD,
      currencyRate,
      preferredCurrency,
      cashierName,
      isTestTransaction = false
    } = req.body;

    if (!store) {
      return res.status(400).json({ error: 'Store is required' });
    }

    const creditor = await resolveOrCreateCreditor({
      store,
      creditorId,
      customerName,
      employeeId
    });

    const resolvedName = (creditor && creditor.fullName) || (customerName && customerName.trim()) || '';
    const resolvedEmployeeId = (creditor && creditor.employeeId) || (employeeId && String(employeeId).trim()) || '';

    if (!resolvedName) {
      return res.status(400).json({ error: 'Customer name is required' });
    }

    // Enhanced products with names and prices
    const enhancedProductsSold = [];

    // Validate products and update inventory
    for (const item of productsSold) {
      const product = await Product.findOne({ _id: item.product, store });
      if (!product) {
        return res.status(404).json({ error: `Product ${item.product} not found in store ${store}` });
      }
      if (product.pieces < item.quantity) {
        return res.status(400).json({ error: `Insufficient quantity for product ${product.item}` });
      }

      // Update product quantity
      await Product.findByIdAndUpdate(
        item.product,
        { $inc: { pieces: -item.quantity } }
      );

      // Add enhanced product information
      enhancedProductsSold.push({
        ...item,
        productName: product.item,
        priceAtSale: {
          USD: product.priceUSD,
          LRD: product.priceLRD
        }
      });
    }

    // Create a new Transaction document for the credit sale
    const newTransaction = new Transaction({
      productsSold: enhancedProductsSold,
      store,
      customerName: resolvedName,
      employeeId: resolvedEmployeeId,
      creditorId: creditor ? creditor._id : null,
      paymentMethod: 'CREDIT',
      currency: 'CREDIT',
      totalAmount: 0,
      amountReceived: 0,
      changeGiven: 0,
      totalLRD: totalLRD || 0,
      totalUSD: totalUSD || 0,
      currencyRate: currencyRate || 0,
      cashierName: cashierName || 'N/A',
      isTestTransaction
    });
    await newTransaction.save();

    // Create credit with the appropriate details, linking the transaction and creditor
    const credit = new Credit({
      productsSold: enhancedProductsSold,
      store,
      customerName: resolvedName,
      employeeId: resolvedEmployeeId,
      creditorId: creditor ? creditor._id : null,
      totalLRD: totalLRD || 0,
      totalUSD: totalUSD || 0,
      status: 'pending',
      preferredCurrency: preferredCurrency || 'LRD',
      transactionId: newTransaction._id
    });

    await credit.save();

    // Update the transaction with the creditId
    newTransaction.creditId = credit._id;
    await newTransaction.save();

    if (creditor) {
      await recalculateCreditorTotals(creditor._id, currencyRate || 197);
    }

    await logAction({
      req,
      action: 'CREDIT_CREATE',
      category: 'CREDITS',
      store,
      targetType: 'Credit',
      targetId: credit._id,
      summary: `Created credit for "${resolvedName}"${resolvedEmployeeId ? ` (ID #: ${resolvedEmployeeId})` : ''} (${enhancedProductsSold.length} item(s), LRD ${Number(credit.totalLRD || 0).toFixed(2)} / $${Number(credit.totalUSD || 0).toFixed(2)})`,
      details: {
        creditId: String(credit._id),
        transactionId: String(newTransaction._id),
        creditorId: creditor ? String(creditor._id) : null,
        customerName: resolvedName,
        employeeId: resolvedEmployeeId,
        itemCount: enhancedProductsSold.length,
        totalLRD: credit.totalLRD || 0,
        totalUSD: credit.totalUSD || 0,
        preferredCurrency: credit.preferredCurrency
      }
    });

    res.status(201).json(credit);
  } catch (error) {
    console.error('Credit creation error:', error);
    res.status(400).json({ error: error.message });
  }
};

// Get all credits for a store
const getCredits = async (req, res) => {
  try {
    const { store, status, creditorId, employeeId, startDate, endDate } = req.query;
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const query = { store };

    if (creditorId) {
      query.creditorId = creditorId;
    }

    if (employeeId && String(employeeId).trim()) {
      query.employeeId = { $regex: escapeRegex(String(employeeId).trim()), $options: 'i' };
    }

    // Add status filter if provided
    if (status && ['pending', 'partial', 'paid'].includes(status)) {
      query.status = status;
    } else if (status === 'unpaid') {
      query.status = { $in: ['pending', 'partial'] };
    }

    // Add date filter if provided
    if (startDate || endDate) {
      query.date = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        query.date.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.date.$lte = end;
      }
    }

    const credits = await Credit.find(query).sort({ date: -1 });
    res.json(credits);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Get a specific credit
const getCreditById = async (req, res) => {
  try {
    const { id } = req.params;
    const { store } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const credit = await Credit.findOne({ _id: id, store });
    if (!credit) {
      return res.status(404).json({ error: 'Credit not found' });
    }
    res.json(credit);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Get credits by customer name, employee ID #, or creditorId
const getCreditsByCustomer = async (req, res) => {
  try {
    const { customerName, employeeId, creditorId, store } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    if (!customerName && !employeeId && !creditorId) {
      return res.status(400).json({ error: 'Customer name, employee ID, or creditor ID parameter is required' });
    }

    const query = { store };
    if (creditorId) {
      query.creditorId = creditorId;
    } else if (customerName && employeeId) {
      query.$and = [
        { customerName: { $regex: escapeRegex(customerName.trim()), $options: 'i' } },
        { employeeId: { $regex: escapeRegex(employeeId.trim()), $options: 'i' } }
      ];
    } else if (customerName) {
      query.customerName = { $regex: escapeRegex(customerName.trim()), $options: 'i' };
    } else if (employeeId) {
      query.employeeId = { $regex: escapeRegex(employeeId.trim()), $options: 'i' };
    }

    const credits = await Credit.find(query).sort({ date: -1 });

    res.json(credits);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Pay for a credit
const payCredit = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      currency,
      store,
      amountReceivedLRD,
      amountReceivedUSD,
      change,
      changeCurrency,
      currencyRate,
      cashierName,
      cashierId,
      notes
    } = req.body;

    if (!store) {
      return res.status(400).json({ error: 'Store is required' });
    }

    // Find the credit (pending or partially paid)
    const credit = await Credit.findOne({ _id: id, store, status: { $in: ['pending', 'partial'] } });
    if (!credit) {
      return res.status(404).json({ error: 'Unpaid credit not found' });
    }

    const EXCHANGE_RATE = Number(currencyRate) || 197;

    // Validate payment information based on currency
    if (currency === 'LRD') {
      if (typeof amountReceivedLRD !== 'number' || amountReceivedLRD <= 0) {
        return res.status(400).json({ error: 'Amount received in LRD must be greater than zero' });
      }
    } else if (currency === 'USD') {
      if (typeof amountReceivedUSD !== 'number' || amountReceivedUSD <= 0) {
        return res.status(400).json({ error: 'Amount received in USD must be greater than zero' });
      }
    } else if (currency === 'BOTH') {
      if (typeof amountReceivedLRD !== 'number' || typeof amountReceivedUSD !== 'number') {
        return res.status(400).json({ error: 'Both LRD and USD amounts must be provided for split payment' });
      }
      if (amountReceivedLRD <= 0 && amountReceivedUSD <= 0) {
        return res.status(400).json({ error: 'Payment amount must be greater than zero' });
      }
    } else {
      return res.status(400).json({ error: 'Invalid payment currency' });
    }

    // Capture creditor balance before payment (if linked to a creditor)
    let creditorBefore = null;
    if (credit.creditorId) {
      creditorBefore = await recalculateCreditorTotals(credit.creditorId, EXCHANGE_RATE);
    }

    // Compute the value of this payment in LRD and the remaining balance
    const paymentValueLRD = (amountReceivedLRD || 0) + ((amountReceivedUSD || 0) * EXCHANGE_RATE);
    const remainingLRD = Math.max(0, (Number(credit.totalLRD) || 0) - (Number(credit.amountPaidLRD) || 0));
    const appliedLRD = round2(Math.min(paymentValueLRD, remainingLRD));
    const appliedUSD = round2(appliedLRD / EXCHANGE_RATE);
    const isPaidInFull = paymentValueLRD >= remainingLRD - 0.001;
    const previousStatus = credit.status || 'pending';

    const balanceBeforeLRD = round2(creditorBefore ? creditorBefore.creditBalanceLRD : remainingLRD);
    const balanceBeforeUSD = round2(creditorBefore ? creditorBefore.creditBalanceUSD : remainingLRD / EXCHANGE_RATE);

    const recordedBy = cashierName || req.actor?.username || '';
    const recordedByRole = req.actor?.userType || '';
    const paymentDate = new Date();
    const resolvedChangeCurrency = currency === 'BOTH' ? (changeCurrency || 'LRD') : currency;

    // Create a transaction for the payment
    const transaction = new Transaction({
      productsSold: credit.productsSold,
      currency,
      store,
      customerName: credit.customerName,
      employeeId: credit.employeeId || '',
      creditorId: credit.creditorId || null,
      creditId: credit._id,
      amountReceivedLRD: currency === 'USD' ? 0 : amountReceivedLRD,
      amountReceivedUSD: currency === 'LRD' ? 0 : amountReceivedUSD,
      change: change || 0,
      changeCurrency: resolvedChangeCurrency,
      totalLRD: appliedLRD,
      totalUSD: appliedUSD,
      cashierId: cashierId || undefined,
      cashierName: recordedBy || undefined,
      date: paymentDate,
      type: 'sale'
    });

    await transaction.save();

    // Record the payment on the credit
    credit.payments.push({
      amountLRD: currency === 'USD' ? 0 : round2(amountReceivedLRD || 0),
      amountUSD: currency === 'LRD' ? 0 : round2(amountReceivedUSD || 0),
      currency,
      change: round2(change || 0),
      changeCurrency: resolvedChangeCurrency,
      currencyRate: EXCHANGE_RATE,
      transaction: transaction._id,
      date: paymentDate
    });
    credit.amountPaidLRD = round2((Number(credit.amountPaidLRD) || 0) + appliedLRD);

    if (isPaidInFull) {
      credit.status = 'paid';
      credit.paidAt = paymentDate;
      credit.paymentTransaction = transaction._id;
    } else {
      credit.status = 'partial';
    }
    await credit.save();

    let updatedCreditor = null;
    if (credit.creditorId) {
      updatedCreditor = await recalculateCreditorTotals(credit.creditorId, EXCHANGE_RATE);
    }

    const newRemainingLRD = Math.max(0, round2((Number(credit.totalLRD) || 0) - (Number(credit.amountPaidLRD) || 0)));
    const balanceAfterLRD = round2(updatedCreditor ? updatedCreditor.creditBalanceLRD : newRemainingLRD);
    const balanceAfterUSD = round2(updatedCreditor ? updatedCreditor.creditBalanceUSD : newRemainingLRD / EXCHANGE_RATE);

    const creditPayment = new CreditPayment({
      store,
      creditorId: credit.creditorId || null,
      customerName: credit.customerName,
      employeeId: credit.employeeId || '',
      paymentScope: 'credit',
      currency,
      amountReceivedLRD: currency === 'USD' ? 0 : round2(amountReceivedLRD || 0),
      amountReceivedUSD: currency === 'LRD' ? 0 : round2(amountReceivedUSD || 0),
      amountAppliedLRD: appliedLRD,
      amountAppliedUSD: appliedUSD,
      change: round2(change || 0),
      changeCurrency: resolvedChangeCurrency,
      currencyRate: EXCHANGE_RATE,
      balanceBeforeLRD,
      balanceAfterLRD,
      balanceBeforeUSD,
      balanceAfterUSD,
      allocations: [
        {
          creditId: credit._id,
          creditDate: credit.date,
          appliedLRD,
          appliedUSD,
          previousStatus,
          newStatus: credit.status,
          creditTotalLRD: round2(credit.totalLRD),
          creditRemainingAfterLRD: newRemainingLRD,
          itemsSummary: summarizeCreditItems(credit.productsSold)
        }
      ],
      transactionId: transaction._id,
      recordedBy,
      recordedByRole,
      notes: typeof notes === 'string' ? notes.trim() : '',
      date: paymentDate
    });
    creditPayment.receiptNumber = generateReceiptNumber(creditPayment._id, paymentDate);
    await creditPayment.save();

    await logAction({
      req,
      action: 'CREDIT_PAYMENT',
      category: 'CREDITS',
      store,
      targetType: 'Credit',
      targetId: credit._id,
      summary: `Recorded ${currency} credit payment (${creditPayment.receiptNumber}) for "${credit.customerName}"${credit.employeeId ? ` (ID #: ${credit.employeeId})` : ''} (Status: ${credit.status}, Remaining: LRD ${newRemainingLRD.toFixed(2)})`,
      details: {
        creditId: String(credit._id),
        paymentId: String(creditPayment._id),
        receiptNumber: creditPayment.receiptNumber,
        creditorId: credit.creditorId ? String(credit.creditorId) : null,
        transactionId: String(transaction._id),
        customerName: credit.customerName,
        employeeId: credit.employeeId || '',
        currency,
        amountReceivedLRD: amountReceivedLRD || 0,
        amountReceivedUSD: amountReceivedUSD || 0,
        paymentValueLRD: Number(paymentValueLRD.toFixed(2)),
        appliedLRD,
        remainingLRD: Number(newRemainingLRD.toFixed(2)),
        newStatus: credit.status
      }
    });

    res.status(200).json({
      credit,
      transaction,
      creditor: updatedCreditor,
      payment: creditPayment
    });
  } catch (error) {
    console.error('Credit payment error:', error);
    res.status(400).json({ error: error.message });
  }
};

// Get credits by date range
const getCreditsByDateRange = async (req, res) => {
  try {
    const { startDate, endDate, store, status } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);

    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    const query = {
      store,
      date: {
        $gte: start,
        $lte: end
      }
    };

    // Add status filter if provided
    if (status && ['pending', 'partial', 'paid'].includes(status)) {
      query.status = status;
    } else if (status === 'unpaid') {
      query.status = { $in: ['pending', 'partial'] };
    }

    const credits = await Credit.find(query).sort({ date: -1 });

    // Calculate totals
    const totals = credits.reduce((acc, credit) => {
      acc.totalLRD += credit.totalLRD;
      acc.totalUSD += credit.totalUSD;
      acc.count += 1;
      return acc;
    }, { totalLRD: 0, totalUSD: 0, count: 0 });

    res.json({
      credits,
      totals
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Get credit balance summary for a store (or all stores when allStores=true)
const getCreditBalance = async (req, res) => {
  try {
    const { store, allStores } = req.query;
    const isAllStores = allStores === 'true';

    if (!isAllStores && !store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const baseQuery = isAllStores ? {} : { store };

    const allCredits = await Credit.find(baseQuery).sort({ date: -1 });

    const pendingTotals = {
      totalLRD: 0,
      totalUSD: 0,
      count: 0,
      partialCount: 0,
      lrdCount: 0,
      usdCount: 0,
      lrdTotal: 0,
      usdTotal: 0
    };

    const paidTotals = {
      totalLRD: 0,
      totalUSD: 0,
      count: 0,
      lrdCount: 0,
      usdCount: 0,
      lrdTotal: 0,
      usdTotal: 0
    };

    const grandTotals = {
      totalLRD: 0,
      totalUSD: 0,
      count: 0,
      lrdCount: 0,
      usdCount: 0,
      lrdTotal: 0,
      usdTotal: 0
    };

    allCredits.forEach((credit) => {
      const cTotalLRD = Number(credit.totalLRD) || 0;
      const cTotalUSD = Number(credit.totalUSD) || 0;
      const lastPayment = Array.isArray(credit.payments) && credit.payments.length > 0
        ? credit.payments[credit.payments.length - 1]
        : null;
      const rate = (lastPayment && Number(lastPayment.currencyRate)) || (cTotalUSD > 0 ? cTotalLRD / cTotalUSD : 197) || 197;

      const isPaid = credit.status === 'paid';
      const paidLRD = isPaid ? cTotalLRD : Math.min(cTotalLRD, Number(credit.amountPaidLRD) || 0);
      const remainingLRD = isPaid ? 0 : Math.max(0, cTotalLRD - paidLRD);

      let paidUSD = 0;
      let remainingUSD = 0;
      if (isPaid) {
        paidUSD = cTotalUSD > 0 ? cTotalUSD : paidLRD / rate;
        remainingUSD = 0;
      } else if (paidLRD <= 0) {
        paidUSD = 0;
        remainingUSD = cTotalUSD > 0 ? cTotalUSD : remainingLRD / rate;
      } else if (cTotalLRD > 0 && cTotalUSD > 0) {
        paidUSD = cTotalUSD * (paidLRD / cTotalLRD);
        remainingUSD = cTotalUSD * (remainingLRD / cTotalLRD);
      } else {
        paidUSD = paidLRD / rate;
        remainingUSD = remainingLRD / rate;
      }

      // Grand totals
      grandTotals.totalLRD += cTotalLRD;
      grandTotals.totalUSD += cTotalUSD > 0 ? cTotalUSD : cTotalLRD / rate;
      grandTotals.count += 1;
      if (credit.preferredCurrency === 'LRD') {
        grandTotals.lrdCount += 1;
        grandTotals.lrdTotal += cTotalLRD;
      } else {
        grandTotals.usdCount += 1;
        grandTotals.usdTotal += cTotalUSD > 0 ? cTotalUSD : cTotalLRD / rate;
      }

      // Outstanding (pending + partial)
      if (!isPaid && remainingLRD > 0.001) {
        pendingTotals.totalLRD += remainingLRD;
        pendingTotals.totalUSD += remainingUSD;
        pendingTotals.count += 1;
        if (credit.status === 'partial') {
          pendingTotals.partialCount += 1;
        }
        if (credit.preferredCurrency === 'LRD') {
          pendingTotals.lrdCount += 1;
          pendingTotals.lrdTotal += remainingLRD;
        } else {
          pendingTotals.usdCount += 1;
          pendingTotals.usdTotal += remainingUSD;
        }
      }

      // Paid amounts (full + partial payments received toward credits)
      if (paidLRD > 0.001) {
        paidTotals.totalLRD += paidLRD;
        paidTotals.totalUSD += paidUSD;
        if (isPaid) {
          paidTotals.count += 1;
          if (credit.preferredCurrency === 'LRD') {
            paidTotals.lrdCount += 1;
          } else {
            paidTotals.usdCount += 1;
          }
        }
        if (credit.preferredCurrency === 'LRD') {
          paidTotals.lrdTotal += paidLRD;
        } else {
          paidTotals.usdTotal += paidUSD;
        }
      }
    });

    const roundGroup = (g) => ({
      ...g,
      totalLRD: round2(g.totalLRD),
      totalUSD: round2(g.totalUSD),
      lrdTotal: round2(g.lrdTotal),
      usdTotal: round2(g.usdTotal)
    });

    const recentCredits = allCredits.slice(0, 20);

    res.json({
      pending: roundGroup(pendingTotals),
      paid: roundGroup(paidTotals),
      total: roundGroup(grandTotals),
      recentCredits
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  createCreditor,
  bulkCreateCreditors,
  getCreditors,
  searchCreditors,
  getCreditorById,
  getCreditPayments,
  payCreditorBalance,
  createCredit,
  getCredits,
  getCreditById,
  getCreditsByCustomer,
  payCredit,
  getCreditsByDateRange,
  getCreditBalance
};
