const Credit = require('../models/Credit');
const Creditor = require('../models/Creditor');
const Product = require('../models/Product');
const Transaction = require('../models/Transaction');
const { logAction } = require('../utils/auditLogger');
const {
  escapeRegex,
  round2,
  resolveOrCreateCreditor,
  recalculateCreditorTotals
} = require('../utils/creditorHelper');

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

    res.json({
      creditor,
      credits
    });
  } catch (error) {
    console.error('Error fetching creditor details:', error);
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
      currencyRate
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

    const paymentValueLRD = (amountReceivedLRD || 0) + ((amountReceivedUSD || 0) * EXCHANGE_RATE);
    const totalAppliedLRD = Math.min(paymentValueLRD, totalRemainingLRD);

    // Determine which credits are touched and collect productsSold for transaction record
    let budgetLRD = totalAppliedLRD;
    const allocations = [];
    const affectedProducts = [];

    for (const credit of unpaidCredits) {
      if (budgetLRD <= 0.001) break;
      const creditRemaining = Math.max(0, (Number(credit.totalLRD) || 0) - (Number(credit.amountPaidLRD) || 0));
      if (creditRemaining <= 0.001) continue;

      const applied = Math.min(budgetLRD, creditRemaining);
      const isCreditPaidInFull = applied >= creditRemaining - 0.001;
      allocations.push({ credit, applied, isCreditPaidInFull });
      if (Array.isArray(credit.productsSold)) {
        affectedProducts.push(...credit.productsSold);
      }
      budgetLRD -= applied;
    }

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
      changeCurrency: currency === 'BOTH' ? changeCurrency : currency,
      totalLRD: round2(totalAppliedLRD),
      totalUSD: round2(totalAppliedLRD / EXCHANGE_RATE),
      type: 'sale'
    });

    await transaction.save();

    const updatedCredits = [];
    for (const { credit, applied, isCreditPaidInFull } of allocations) {
      const shareRatio = totalAppliedLRD > 0 ? applied / totalAppliedLRD : 0;
      credit.payments.push({
        amountLRD: currency === 'USD' ? 0 : round2((amountReceivedLRD || 0) * shareRatio),
        amountUSD: currency === 'LRD' ? 0 : round2((amountReceivedUSD || 0) * shareRatio),
        currency,
        change: 0,
        changeCurrency: currency === 'BOTH' ? changeCurrency : currency,
        currencyRate: EXCHANGE_RATE,
        transaction: transaction._id
      });

      credit.amountPaidLRD = round2((Number(credit.amountPaidLRD) || 0) + applied);
      if (isCreditPaidInFull) {
        credit.status = 'paid';
        credit.paidAt = new Date();
        credit.paymentTransaction = transaction._id;
      } else {
        credit.status = 'partial';
      }

      await credit.save();
      updatedCredits.push(credit);
    }

    const updatedCreditor = await recalculateCreditorTotals(creditor._id, EXCHANGE_RATE);

    await logAction({
      req,
      action: 'CREDIT_BALANCE_PAYMENT',
      category: 'CREDITS',
      store,
      targetType: 'Creditor',
      targetId: creditor._id,
      summary: `Recorded ${currency} consolidated credit payment for "${creditor.fullName}" (ID #: ${creditor.employeeId}) across ${updatedCredits.length} credit(s) — Remaining: LRD ${Number(updatedCreditor.creditBalanceLRD || 0).toFixed(2)}`,
      details: {
        creditorId: String(creditor._id),
        transactionId: String(transaction._id),
        customerName: creditor.fullName,
        employeeId: creditor.employeeId,
        currency,
        amountReceivedLRD: amountReceivedLRD || 0,
        amountReceivedUSD: amountReceivedUSD || 0,
        appliedLRD: round2(totalAppliedLRD),
        affectedCreditIds: updatedCredits.map((c) => String(c._id)),
        newBalanceLRD: updatedCreditor.creditBalanceLRD
      }
    });

    res.status(200).json({
      creditor: updatedCreditor,
      transaction,
      updatedCredits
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
      currencyRate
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

    // Compute the value of this payment in LRD and the remaining balance
    const paymentValueLRD = (amountReceivedLRD || 0) + ((amountReceivedUSD || 0) * EXCHANGE_RATE);
    const remainingLRD = Math.max(0, credit.totalLRD - (credit.amountPaidLRD || 0));
    const isPaidInFull = paymentValueLRD >= remainingLRD - 0.001;

    // Create a transaction for the payment
    const transaction = new Transaction({
      productsSold: credit.productsSold,
      currency,
      store,
      customerName: credit.customerName,
      employeeId: credit.employeeId || '',
      creditorId: credit.creditorId || null,
      amountReceivedLRD: currency === 'USD' ? 0 : amountReceivedLRD,
      amountReceivedUSD: currency === 'LRD' ? 0 : amountReceivedUSD,
      change,
      changeCurrency: currency === 'BOTH' ? changeCurrency : currency,
      totalLRD: isPaidInFull ? credit.totalLRD : paymentValueLRD,
      totalUSD: isPaidInFull ? credit.totalUSD : paymentValueLRD / EXCHANGE_RATE,
      type: 'sale'
    });

    await transaction.save();

    // Record the payment on the credit
    credit.payments.push({
      amountLRD: amountReceivedLRD || 0,
      amountUSD: amountReceivedUSD || 0,
      currency,
      change: change || 0,
      changeCurrency: currency === 'BOTH' ? changeCurrency : currency,
      currencyRate: EXCHANGE_RATE,
      transaction: transaction._id
    });
    credit.amountPaidLRD = (credit.amountPaidLRD || 0) + Math.min(paymentValueLRD, remainingLRD);

    if (isPaidInFull) {
      credit.status = 'paid';
      credit.paidAt = new Date();
      credit.paymentTransaction = transaction._id;
    } else {
      credit.status = 'partial';
    }
    await credit.save();

    let updatedCreditor = null;
    if (credit.creditorId) {
      updatedCreditor = await recalculateCreditorTotals(credit.creditorId, EXCHANGE_RATE);
    }

    const newRemainingLRD = Math.max(0, (credit.totalLRD || 0) - (credit.amountPaidLRD || 0));

    await logAction({
      req,
      action: 'CREDIT_PAYMENT',
      category: 'CREDITS',
      store,
      targetType: 'Credit',
      targetId: credit._id,
      summary: `Recorded ${currency} credit payment for "${credit.customerName}"${credit.employeeId ? ` (ID #: ${credit.employeeId})` : ''} (Status: ${credit.status}, Remaining: LRD ${newRemainingLRD.toFixed(2)})`,
      details: {
        creditId: String(credit._id),
        creditorId: credit.creditorId ? String(credit.creditorId) : null,
        transactionId: String(transaction._id),
        customerName: credit.customerName,
        employeeId: credit.employeeId || '',
        currency,
        amountReceivedLRD: amountReceivedLRD || 0,
        amountReceivedUSD: amountReceivedUSD || 0,
        paymentValueLRD: Number(paymentValueLRD.toFixed(2)),
        remainingLRD: Number(newRemainingLRD.toFixed(2)),
        newStatus: credit.status
      }
    });

    res.status(200).json({
      credit,
      transaction,
      creditor: updatedCreditor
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

// Get credit balance summary for a store
const getCreditBalance = async (req, res) => {
  try {
    const { store } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    // Get unpaid credits (pending + partially paid)
    const pendingCredits = await Credit.find({ store, status: { $in: ['pending', 'partial'] } });

    // Calculate outstanding balances for unpaid credits
    const pendingTotals = pendingCredits.reduce((acc, credit) => {
      const lastPayment = credit.payments[credit.payments.length - 1];
      const rate = (lastPayment && lastPayment.currencyRate) || 197;
      const remainingLRD = Math.max(0, credit.totalLRD - (credit.amountPaidLRD || 0));
      const remainingUSD = remainingLRD / rate;
      acc.totalLRD += remainingLRD;
      acc.totalUSD += remainingUSD;
      acc.count += 1;

      // Count by preferred currency
      if (credit.preferredCurrency === 'LRD') {
        acc.lrdCount += 1;
        acc.lrdTotal += remainingLRD;
      } else {
        acc.usdCount += 1;
        acc.usdTotal += remainingUSD;
      }

      return acc;
    }, { totalLRD: 0, totalUSD: 0, count: 0, lrdCount: 0, usdCount: 0, lrdTotal: 0, usdTotal: 0 });

    // Get paid credits
    const paidCredits = await Credit.find({ store, status: 'paid' });

    // Calculate totals for paid credits
    const paidTotals = paidCredits.reduce((acc, credit) => {
      acc.totalLRD += credit.totalLRD;
      acc.totalUSD += credit.totalUSD;
      acc.count += 1;

      // Count by preferred currency
      if (credit.preferredCurrency === 'LRD') {
        acc.lrdCount += 1;
        acc.lrdTotal += credit.totalLRD;
      } else {
        acc.usdCount += 1;
        acc.usdTotal += credit.totalUSD;
      }

      return acc;
    }, { totalLRD: 0, totalUSD: 0, count: 0, lrdCount: 0, usdCount: 0, lrdTotal: 0, usdTotal: 0 });

    // Get recent credits (both pending and paid)
    const recentCredits = await Credit.find({ store })
      .sort({ date: -1 })
      .limit(20);

    res.json({
      pending: pendingTotals,
      paid: paidTotals,
      total: {
        totalLRD: pendingTotals.totalLRD + paidTotals.totalLRD,
        totalUSD: pendingTotals.totalUSD + paidTotals.totalUSD,
        count: pendingTotals.count + paidTotals.count,
        lrdCount: pendingTotals.lrdCount + paidTotals.lrdCount,
        usdCount: pendingTotals.usdCount + paidTotals.usdCount,
        lrdTotal: pendingTotals.lrdTotal + paidTotals.lrdTotal,
        usdTotal: pendingTotals.usdTotal + paidTotals.usdTotal
      },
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
  payCreditorBalance,
  createCredit,
  getCredits,
  getCreditById,
  getCreditsByCustomer,
  payCredit,
  getCreditsByDateRange,
  getCreditBalance
};
