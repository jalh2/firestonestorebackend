const Transaction = require('../models/Transaction');
const Product = require('../models/Product');
const { logAction } = require('../utils/auditLogger');

// Transaction controller methods will be added here

const Credit = require('../models/Credit'); // Make sure Credit model is imported
const { resolveOrCreateCreditor, recalculateCreditorTotals, round2 } = require('../utils/creditorHelper');
const { fetchCombinedCreditPayments } = require('../utils/creditPaymentHelper');
const createTransaction = async (req, res) => {
  console.log('[TransactionController] Entered createTransaction function.');
  try {
    const { 
      productsSold, 
      currency, 
      store, 
      amountReceivedLRD,
      amountReceivedUSD,
      change,
      changeCurrency,
      totalLRD,
      totalUSD,
      currencyRate,
      customerName, // Added for credit transactions
      employeeId, // Employee ID # for credit transactions
      creditorId, // Linked Creditor _id for credit transactions
      // New discount fields
      discountType,
      discountValue,
      discountAmount,
      subtotal,
      cashierId,
      cashierName
    } = req.body;

    if (!store) {
      return res.status(400).json({ error: 'Store is required' });
    }

    // Use the provided currency rate or default to 197 if not provided
    const EXCHANGE_RATE = currencyRate || 197;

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

    // Validate payment information based on currency
    if (currency === 'LRD') {
      if (typeof amountReceivedLRD !== 'number' || amountReceivedLRD < totalLRD) {
        return res.status(400).json({ error: 'Amount received in LRD must be greater than or equal to the total' });
      }
    } else if (currency === 'USD') {
      if (typeof amountReceivedUSD !== 'number' || amountReceivedUSD < totalUSD) {
        return res.status(400).json({ error: 'Amount received in USD must be greater than or equal to the total' });
      }
    } else if (currency === 'BOTH') {
      if (typeof amountReceivedLRD !== 'number' || typeof amountReceivedUSD !== 'number') {
        return res.status(400).json({ error: 'Both LRD and USD amounts must be provided for split payment' });
      }
      
      // Check if combined payment is sufficient using the dynamic exchange rate
      const totalPaymentValueLRD = amountReceivedLRD + (amountReceivedUSD * EXCHANGE_RATE);
      
      if (totalPaymentValueLRD < totalLRD) {
        return res.status(400).json({ error: 'Combined payment amount is insufficient' });
      }
    }

    let resolvedCreditor = null;
    let resolvedCustomerName = typeof customerName === 'string' ? customerName.trim() : '';
    let resolvedEmployeeId = typeof employeeId === 'string' ? employeeId.trim() : '';

    if (currency === 'CREDIT') {
      resolvedCreditor = await resolveOrCreateCreditor({
        store,
        creditorId,
        customerName: resolvedCustomerName,
        employeeId: resolvedEmployeeId
      });

      if (resolvedCreditor) {
        resolvedCustomerName = resolvedCreditor.fullName;
        resolvedEmployeeId = resolvedCreditor.employeeId;
      }

      if (!resolvedCustomerName) {
        return res.status(400).json({ error: 'Customer name is required for credit transactions' });
      }
      // For CREDIT, no cash is received upfront, so no amount validation here.
    }

    // Create transaction with the appropriate payment details
    const transactionData = {
      productsSold: enhancedProductsSold,
      currency,
      store,
      customerName: currency === 'CREDIT' ? resolvedCustomerName : undefined,
      employeeId: currency === 'CREDIT' ? resolvedEmployeeId : undefined,
      creditorId: currency === 'CREDIT' && resolvedCreditor ? resolvedCreditor._id : null,
      amountReceivedLRD: currency === 'CREDIT' ? 0 : (currency === 'USD' ? 0 : amountReceivedLRD),
      amountReceivedUSD: currency === 'CREDIT' ? 0 : (currency === 'LRD' ? 0 : amountReceivedUSD),
      change: currency === 'CREDIT' ? 0 : change,
      totalLRD: totalLRD || 0,
      totalUSD: totalUSD || 0,
      // Add discount information
      discountType: discountType || 'none',
      discountValue: discountValue || 0,
      discountAmount: discountAmount || 0,
      subtotal: subtotal || 0,
      cashierId: cashierId || undefined,
      cashierName: cashierName || undefined
    };

    // Only include changeCurrency for non-credit transactions
    if (currency !== 'CREDIT') {
      transactionData.changeCurrency = currency === 'BOTH' ? changeCurrency : currency;
    }

    const transaction = new Transaction(transactionData);

    await transaction.save();

    if (transaction.currency === 'CREDIT') {
      const creditProductsSold = enhancedProductsSold.map(p => ({
        product: p.product, // ObjectId of the product
        productName: p.productName,
        quantity: p.quantity,
        priceAtSale: p.priceAtSale
      }));

      const creditSale = new Credit({
        customerName: resolvedCustomerName,
        employeeId: resolvedEmployeeId,
        creditorId: resolvedCreditor ? resolvedCreditor._id : null,
        store: transaction.store,
        productsSold: creditProductsSold,
        totalLRD: transaction.totalLRD,
        totalUSD: transaction.totalUSD,
        status: 'pending',
        preferredCurrency: transaction.store === 'store1' ? 'LRD' : 'USD', // Example default
        transactionId: transaction._id
      });
      await creditSale.save();

      if (resolvedCreditor) {
        await recalculateCreditorTotals(resolvedCreditor._id, EXCHANGE_RATE);
      }

      const updatedTransaction = await Transaction.findByIdAndUpdate(
        transaction._id,
        { $set: { creditId: creditSale._id } },
        { new: true }
      );

      await logAction({
        req,
        action: 'SALE_CREATE',
        category: 'SALES',
        store: transaction.store,
        targetType: 'Transaction',
        targetId: transaction._id,
        summary: `Created credit sale for "${resolvedCustomerName}"${resolvedEmployeeId ? ` (ID #: ${resolvedEmployeeId})` : ''} (${enhancedProductsSold.length} item(s), LRD ${Number(transaction.totalLRD || 0).toFixed(2)} / $${Number(transaction.totalUSD || 0).toFixed(2)})`,
        details: {
          transactionId: String(transaction._id),
          creditId: String(creditSale._id),
          creditorId: resolvedCreditor ? String(resolvedCreditor._id) : null,
          currency: transaction.currency,
          customerName: resolvedCustomerName,
          employeeId: resolvedEmployeeId,
          itemCount: enhancedProductsSold.length,
          totalLRD: transaction.totalLRD || 0,
          totalUSD: transaction.totalUSD || 0,
          discountType: transaction.discountType || 'none',
          discountAmount: transaction.discountAmount || 0,
          cashierName: cashierName || req.actor?.username || ''
        }
      });

      res.status(201).json(updatedTransaction || transaction);
    } else {
      await logAction({
        req,
        action: 'SALE_CREATE',
        category: 'SALES',
        store: transaction.store,
        targetType: 'Transaction',
        targetId: transaction._id,
        summary: `Completed ${transaction.currency} sale (${enhancedProductsSold.length} item(s), LRD ${Number(transaction.totalLRD || 0).toFixed(2)} / $${Number(transaction.totalUSD || 0).toFixed(2)})`,
        details: {
          transactionId: String(transaction._id),
          currency: transaction.currency,
          itemCount: enhancedProductsSold.length,
          totalLRD: transaction.totalLRD || 0,
          totalUSD: transaction.totalUSD || 0,
          amountReceivedLRD: transaction.amountReceivedLRD || 0,
          amountReceivedUSD: transaction.amountReceivedUSD || 0,
          change: transaction.change || 0,
          changeCurrency: transaction.changeCurrency || '',
          discountType: transaction.discountType || 'none',
          discountAmount: transaction.discountAmount || 0,
          cashierName: cashierName || req.actor?.username || ''
        }
      });

      res.status(201).json(transaction);
    }
  } catch (error) {
    console.error('Transaction error:', error);
    res.status(400).json({ error: error.message });
  }
};

const getTransactions = async (req, res) => {
  try {
    const { store } = req.query;
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const transactions = await Transaction.find({ store })
      .sort({ date: -1 })
      .limit(50);
    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getTransactionById = async (req, res) => {
  try {
    const { id } = req.params;
    const { store } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const transaction = await Transaction.findOne({ _id: id, store });
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' });
    }
    res.json(transaction);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getTransactionsByDate = async (req, res) => {
  try {
    const { date, store } = req.query;
    
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const startDate = new Date(date);
    startDate.setHours(0, 0, 0, 0);
    
    const endDate = new Date(date);
    endDate.setHours(23, 59, 59, 999);

    const transactions = await Transaction.find({
      store,
      date: {
        $gte: startDate,
        $lte: endDate
      }
    }).sort({ date: -1 });

    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getTransactionsByProduct = async (req, res) => {
  try {
    const { productId, store } = req.params;
    const transactions = await Transaction.find({
      'productsSold.product': productId,
      store,
      type: 'sale'
    }).populate('productsSold.product');

    // Calculate totals
    const totals = transactions.reduce((acc, transaction) => {
      if (transaction.currency === 'LRD') {
        acc.totalLRD += transaction.totalLRD;
      } else {
        acc.totalUSD += transaction.totalUSD;
      }
      acc.totalQuantity += transaction.productsSold[0].quantity;
      return acc;
    }, { totalLRD: 0, totalUSD: 0, totalQuantity: 0 });

    res.json({ 
      transactions,
      totals
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getTransactionsByDateRange = async (req, res) => {
  try {
    const { startDate, endDate, store } = req.query;
    
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);
    
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    const transactions = await Transaction.find({
      store,
      date: {
        $gte: start,
        $lte: end
      }
    }).sort({ date: -1 });

    // Calculate totals
    let totalLRD = 0;
    let totalUSD = 0;
    let totalItems = 0;

    transactions.forEach(transaction => {
      if (transaction.currency === 'LRD') {
        totalLRD += transaction.totalLRD || 0;
      } else {
        totalUSD += transaction.totalUSD || 0;
      }
      transaction.productsSold.forEach(product => {
        totalItems += product.quantity;
      });
    });

    res.json({
      transactions,
      summary: {
        totalLRD,
        totalUSD,
        totalItems,
        transactionCount: transactions.length
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getSalesReport = async (req, res) => {
  try {
    const { startDate, endDate, store, allStores, cashierId } = req.query;
    const isAllStores = allStores === 'true' || allStores === true;
    
    if (!isAllStores && !store) {
      return res.status(400).json({ error: 'Either store parameter or allStores flag is required' });
    }

    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);
    
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    // Build query based on whether we want all stores or a specific store
    const baseQuery = {
      date: {
        $gte: start,
        $lte: end
      }
    };

    if (!isAllStores) {
      baseQuery.store = store;
    }

    if (cashierId) {
      baseQuery.cashierId = cashierId;
    }

    // Get sales transactions
    const salesQuery = { ...baseQuery, type: 'sale' };
    const salesTransactions = await Transaction.find(salesQuery).sort({ date: -1 });

    // Get return transactions
    const returnsQuery = { ...baseQuery, type: 'return' };
    const returnTransactions = await Transaction.find(returnsQuery).sort({ date: -1 });

    // Get recent transactions with payment details (both sales and returns)
    const recentTransactionsQuery = { ...baseQuery, type: { $in: ['sale', 'return'] } };
    const recentTransactions = await Transaction.find(recentTransactionsQuery)
      .sort({ date: -1 })
      .limit(50)
      .select('_id date store currency customerName employeeId totalLRD totalUSD amountReceivedLRD amountReceivedUSD change changeCurrency productsSold type');

    // Helper factories for daily & store buckets
    const createDailyBucket = (dateKey) => ({
      date: dateKey,
      totalLRD: 0,
      totalUSD: 0,
      transactions: 0,
      returns: 0,
      items: 0,
      creditLRD: 0,
      creditUSD: 0,
      creditCount: 0,
      creditPaymentsLRD: 0,
      creditPaymentsUSD: 0,
      creditPaymentsCount: 0
    });

    const createStoreBucket = (storeName) => ({
      store: storeName,
      totalLRD: 0,
      totalUSD: 0,
      transactions: 0,
      returns: 0,
      items: 0,
      creditLRD: 0,
      creditUSD: 0,
      creditCount: 0,
      creditPaymentsLRD: 0,
      creditPaymentsUSD: 0,
      creditPaymentsCount: 0,
      outstandingCreditLRD: 0,
      outstandingCreditUSD: 0,
      outstandingCreditCount: 0
    });

    // Process transactions for report
    let dailyTotals = {};
    let productTotals = {};
    let storeTotals = {};
    let overallTotals = { 
      totalLRD: 0, 
      totalUSD: 0, 
      totalItems: 0, 
      totalTransactions: 0,
      totalReturns: 0,
      totalAmountReceivedLRD: 0,
      totalAmountReceivedUSD: 0,
      totalChangeLRD: 0,
      totalChangeUSD: 0,
      creditSalesLRD: 0,
      creditSalesUSD: 0,
      creditSalesCount: 0,
      creditPaymentsLRD: 0,
      creditPaymentsUSD: 0,
      creditPaymentsCount: 0
    };

    // Process sales transactions
    salesTransactions.forEach(transaction => {
      // Process daily totals
      const dateKey = transaction.date.toISOString().split('T')[0];
      if (!dailyTotals[dateKey]) {
        dailyTotals[dateKey] = createDailyBucket(dateKey);
      }

      // Calculate actual sale values based on transaction currency
      let actualSaleLRD = 0;
      let actualSaleUSD = 0;
      const subtotalLRDFromProducts = transaction.productsSold.reduce((acc, p) => acc + ((p.priceAtSale.LRD || 0) * p.quantity), 0);
      const subtotalUSDFromProducts = transaction.productsSold.reduce((acc, p) => acc + ((p.priceAtSale.USD || 0) * p.quantity), 0);

      if (transaction.currency === 'LRD') {
        actualSaleLRD = subtotalLRDFromProducts - (transaction.discountAmount && transaction.discountAmount.LRD || 0);
      } else if (transaction.currency === 'USD') {
        actualSaleUSD = subtotalUSDFromProducts - (transaction.discountAmount && transaction.discountAmount.USD || 0);
      } else if (transaction.currency === 'BOTH') {
        actualSaleLRD = transaction.totalLRD || 0;
        actualSaleUSD = transaction.totalUSD || 0;
      }

      // Update daily totals
      dailyTotals[dateKey].totalLRD += actualSaleLRD;
      overallTotals.totalLRD += actualSaleLRD;
      dailyTotals[dateKey].totalUSD += actualSaleUSD;
      overallTotals.totalUSD += actualSaleUSD;
      dailyTotals[dateKey].transactions += 1;
      overallTotals.totalTransactions += 1;

      // Track payment details for overall totals from sales transactions
      if (transaction.amountReceivedLRD) {
        overallTotals.totalAmountReceivedLRD += transaction.amountReceivedLRD;
      }
      if (transaction.amountReceivedUSD) {
        overallTotals.totalAmountReceivedUSD += transaction.amountReceivedUSD;
      }
      // Use specific changeLRD and changeUSD fields from the transaction model
      if (transaction.changeLRD) { 
        overallTotals.totalChangeLRD += transaction.changeLRD;
      }
      if (transaction.changeUSD) { 
        overallTotals.totalChangeUSD += transaction.changeUSD;
      }

      // Process store totals
      if (!storeTotals[transaction.store]) {
        storeTotals[transaction.store] = createStoreBucket(transaction.store);
      }

      // Update store totals (using already calculated actualSaleLRD and actualSaleUSD)
      storeTotals[transaction.store].totalLRD += actualSaleLRD;
      storeTotals[transaction.store].totalUSD += actualSaleUSD;
      storeTotals[transaction.store].transactions += 1;

      // Process product totals and item counts
      transaction.productsSold.forEach(product => {
        const quantity = product.quantity || 0;
        dailyTotals[dateKey].items += quantity;
        storeTotals[transaction.store].items += quantity;
        overallTotals.totalItems += quantity;

        const productKey = `${product.productName}_${transaction.store}`;
        if (!productTotals[productKey]) {
          productTotals[productKey] = {
            name: product.productName,
            store: transaction.store,
            quantitySold: 0,
            quantityReturned: 0,
            totalLRD: 0,
            totalUSD: 0
          };
        }

        productTotals[productKey].quantitySold += quantity;

        // Calculate product revenue based on transaction currency (gross values for product-level reporting)
        let productSaleLRDValue = 0;
        let productSaleUSDValue = 0;
        if (transaction.currency === 'LRD') {
          productSaleLRDValue = (product.priceAtSale.LRD || 0) * quantity;
        } else if (transaction.currency === 'USD') {
          productSaleUSDValue = (product.priceAtSale.USD || 0) * quantity;
        } else if (transaction.currency === 'BOTH') {
          productSaleLRDValue = (product.priceAtSale.LRD || 0) * quantity;
          productSaleUSDValue = (product.priceAtSale.USD || 0) * quantity;
        }
        productTotals[productKey].totalLRD += productSaleLRDValue;
        productTotals[productKey].totalUSD += productSaleUSDValue;
      });
    });

    // Process return transactions
    returnTransactions.forEach(transaction => {
      // Process daily totals
      const dateKey = transaction.date.toISOString().split('T')[0];
      if (!dailyTotals[dateKey]) {
        dailyTotals[dateKey] = createDailyBucket(dateKey);
      }

      // Calculate actual return values based on transaction currency
      let actualReturnLRD = 0;
      let actualReturnUSD = 0;
      const subtotalLRDFromReturnProducts = transaction.productsSold.reduce((acc, p) => acc + ((p.priceAtSale.LRD || 0) * p.quantity), 0);
      const subtotalUSDFromReturnProducts = transaction.productsSold.reduce((acc, p) => acc + ((p.priceAtSale.USD || 0) * p.quantity), 0);

      if (transaction.currency === 'LRD') {
        actualReturnLRD = subtotalLRDFromReturnProducts - (transaction.discountAmount && transaction.discountAmount.LRD || 0);
      } else if (transaction.currency === 'USD') {
        actualReturnUSD = subtotalUSDFromReturnProducts - (transaction.discountAmount && transaction.discountAmount.USD || 0);
      } else if (transaction.currency === 'BOTH') {
        actualReturnLRD = transaction.totalLRD || 0;
        actualReturnUSD = transaction.totalUSD || 0;
      }

      // Update daily totals for returns
      dailyTotals[dateKey].totalLRD -= actualReturnLRD;
      overallTotals.totalLRD -= actualReturnLRD;
      dailyTotals[dateKey].totalUSD -= actualReturnUSD;
      overallTotals.totalUSD -= actualReturnUSD;
      dailyTotals[dateKey].returns += 1;
      overallTotals.totalReturns += 1;

      // Process store totals
      if (!storeTotals[transaction.store]) {
        storeTotals[transaction.store] = createStoreBucket(transaction.store);
      }

      // Update store totals for returns (using already calculated actualReturnLRD and actualReturnUSD)
      storeTotals[transaction.store].totalLRD -= actualReturnLRD;
      storeTotals[transaction.store].totalUSD -= actualReturnUSD;
      storeTotals[transaction.store].returns += 1;

      // Process product totals and item counts for returns
      transaction.productsSold.forEach(product => {
        const quantity = product.quantity || 0;
        dailyTotals[dateKey].items -= quantity; // Subtract returned items from daily total
        storeTotals[transaction.store].items -= quantity; // Subtract returned items from store total
        overallTotals.totalItems -= quantity; // Subtract returned items from overall total

        const productKey = `${product.productName}_${transaction.store}`;
        if (!productTotals[productKey]) {
          productTotals[productKey] = {
            name: product.productName,
            store: transaction.store,
            quantitySold: 0,
            quantityReturned: 0,
            totalLRD: 0,
            totalUSD: 0
          };
        }

        productTotals[productKey].quantityReturned += quantity;

        // Calculate product value for returns based on transaction currency (gross values for product-level reporting)
        let productReturnLRDValue = 0;
        let productReturnUSDValue = 0;
        if (transaction.currency === 'LRD') {
          productReturnLRDValue = (product.priceAtSale.LRD || 0) * quantity;
        } else if (transaction.currency === 'USD') {
          productReturnUSDValue = (product.priceAtSale.USD || 0) * quantity;
        } else if (transaction.currency === 'BOTH') {
          productReturnLRDValue = (product.priceAtSale.LRD || 0) * quantity;
          productReturnUSDValue = (product.priceAtSale.USD || 0) * quantity;
        }
        productTotals[productKey].totalLRD -= productReturnLRDValue;
        productTotals[productKey].totalUSD -= productReturnUSDValue;
      });
    });

    // --- Credit Totals for the Selected Period & Store Scope ---
    const creditRangeQuery = {
      date: { $gte: start, $lte: end }
    };
    if (!isAllStores) {
      creditRangeQuery.store = store;
    }
    if (cashierId) {
      const cashierCreditTxIds = salesTransactions
        .filter((t) => t.currency === 'CREDIT')
        .map((t) => t._id);
      creditRangeQuery.transactionId = { $in: cashierCreditTxIds };
    }

    const periodCredits = await Credit.find(creditRangeQuery).lean();
    const { payments: rawPeriodPayments } = await fetchCombinedCreditPayments({
      store,
      allStores: isAllStores,
      startDate: start,
      endDate: end
    });

    const cashierTxIdSet = cashierId
      ? new Set(salesTransactions.map((t) => String(t._id)))
      : null;

    const periodPayments = cashierTxIdSet
      ? rawPeriodPayments.filter((p) => p.transactionId && cashierTxIdSet.has(String(p.transactionId)))
      : rawPeriodPayments;

    const creditTotals = {
      creditSalesLRD: 0,
      creditSalesUSD: 0,
      creditSalesCount: 0,
      creditUnpaidInPeriodLRD: 0,
      creditUnpaidInPeriodUSD: 0,
      creditUnpaidInPeriodCount: 0,
      creditPaidInPeriodLRD: 0,
      creditPaidInPeriodUSD: 0,
      creditPaymentsLRD: 0,
      creditPaymentsUSD: 0,
      creditPaymentsCount: 0,
      creditPaymentsReceivedLRD: 0,
      creditPaymentsReceivedUSD: 0
    };

    periodCredits.forEach((credit) => {
      const cTotalLRD = Number(credit.totalLRD) || 0;
      const cTotalUSD = Number(credit.totalUSD) || 0;
      const isPaid = credit.status === 'paid';
      const paidLRD = isPaid ? cTotalLRD : Math.min(cTotalLRD, Number(credit.amountPaidLRD) || 0);
      const remLRD = isPaid ? 0 : Math.max(0, cTotalLRD - paidLRD);
      const rate = cTotalUSD > 0 ? cTotalLRD / cTotalUSD : 197;
      const remUSD = isPaid ? 0 : (cTotalLRD > 0 && cTotalUSD > 0 ? cTotalUSD * (remLRD / cTotalLRD) : remLRD / rate);
      const paidUSD = isPaid ? (cTotalUSD > 0 ? cTotalUSD : paidLRD / rate) : (cTotalLRD > 0 && cTotalUSD > 0 ? cTotalUSD * (paidLRD / cTotalLRD) : paidLRD / rate);

      creditTotals.creditSalesLRD += cTotalLRD;
      creditTotals.creditSalesUSD += cTotalUSD;
      creditTotals.creditSalesCount += 1;
      creditTotals.creditPaidInPeriodLRD += paidLRD;
      creditTotals.creditPaidInPeriodUSD += paidUSD;
      if (!isPaid && remLRD > 0.001) {
        creditTotals.creditUnpaidInPeriodLRD += remLRD;
        creditTotals.creditUnpaidInPeriodUSD += remUSD;
        creditTotals.creditUnpaidInPeriodCount += 1;
      }

      const dateKey = new Date(credit.date || credit.createdAt).toISOString().split('T')[0];
      if (!dailyTotals[dateKey]) {
        dailyTotals[dateKey] = createDailyBucket(dateKey);
      }
      dailyTotals[dateKey].creditLRD += cTotalLRD;
      dailyTotals[dateKey].creditUSD += cTotalUSD;
      dailyTotals[dateKey].creditCount += 1;

      if (credit.store) {
        if (!storeTotals[credit.store]) {
          storeTotals[credit.store] = createStoreBucket(credit.store);
        }
        storeTotals[credit.store].creditLRD += cTotalLRD;
        storeTotals[credit.store].creditUSD += cTotalUSD;
        storeTotals[credit.store].creditCount += 1;
      }
    });

    periodPayments.forEach((payment) => {
      const appliedLRD = Number(payment.amountAppliedLRD) || 0;
      const appliedUSD = Number(payment.amountAppliedUSD) || 0;
      const receivedLRD = Number(payment.amountReceivedLRD) || 0;
      const receivedUSD = Number(payment.amountReceivedUSD) || 0;

      creditTotals.creditPaymentsLRD += appliedLRD;
      creditTotals.creditPaymentsUSD += appliedUSD;
      creditTotals.creditPaymentsCount += 1;
      creditTotals.creditPaymentsReceivedLRD += receivedLRD;
      creditTotals.creditPaymentsReceivedUSD += receivedUSD;

      const dateKey = new Date(payment.date || payment.createdAt).toISOString().split('T')[0];
      if (!dailyTotals[dateKey]) {
        dailyTotals[dateKey] = createDailyBucket(dateKey);
      }
      dailyTotals[dateKey].creditPaymentsLRD += appliedLRD;
      dailyTotals[dateKey].creditPaymentsUSD += appliedUSD;
      dailyTotals[dateKey].creditPaymentsCount += 1;

      if (payment.store) {
        if (!storeTotals[payment.store]) {
          storeTotals[payment.store] = createStoreBucket(payment.store);
        }
        storeTotals[payment.store].creditPaymentsLRD += appliedLRD;
        storeTotals[payment.store].creditPaymentsUSD += appliedUSD;
        storeTotals[payment.store].creditPaymentsCount += 1;
      }
    });

    // Attach current outstanding credit balance per store (useful for Store Performance table)
    const unpaidCreditsQuery = { status: { $in: ['pending', 'partial'] } };
    if (!isAllStores) {
      unpaidCreditsQuery.store = store;
    }
    const allUnpaidCredits = await Credit.find(unpaidCreditsQuery).lean();
    allUnpaidCredits.forEach((credit) => {
      const cTotalLRD = Number(credit.totalLRD) || 0;
      const cTotalUSD = Number(credit.totalUSD) || 0;
      const paidLRD = Number(credit.amountPaidLRD) || 0;
      const remLRD = Math.max(0, cTotalLRD - paidLRD);
      if (remLRD <= 0.001) return;
      const lastPayment = Array.isArray(credit.payments) && credit.payments.length > 0
        ? credit.payments[credit.payments.length - 1]
        : null;
      const rate = (lastPayment && Number(lastPayment.currencyRate)) || (cTotalUSD > 0 ? cTotalLRD / cTotalUSD : 197) || 197;
      const remUSD = cTotalLRD > 0 && cTotalUSD > 0 ? cTotalUSD * (remLRD / cTotalLRD) : remLRD / rate;

      if (credit.store) {
        if (!storeTotals[credit.store]) {
          storeTotals[credit.store] = createStoreBucket(credit.store);
        }
        storeTotals[credit.store].outstandingCreditLRD += remLRD;
        storeTotals[credit.store].outstandingCreditUSD += remUSD;
        storeTotals[credit.store].outstandingCreditCount += 1;
      }
    });

    // Round credit totals cleanly
    Object.keys(creditTotals).forEach((k) => {
      if (!k.toLowerCase().includes('count')) {
        creditTotals[k] = round2(creditTotals[k]);
      }
    });

    overallTotals.creditSalesLRD = creditTotals.creditSalesLRD;
    overallTotals.creditSalesUSD = creditTotals.creditSalesUSD;
    overallTotals.creditSalesCount = creditTotals.creditSalesCount;
    overallTotals.creditPaymentsLRD = creditTotals.creditPaymentsLRD;
    overallTotals.creditPaymentsUSD = creditTotals.creditPaymentsUSD;
    overallTotals.creditPaymentsCount = creditTotals.creditPaymentsCount;

    // Ensure no negative values in the totals
    Object.keys(dailyTotals).forEach(key => {
      dailyTotals[key].totalLRD = Math.max(0, dailyTotals[key].totalLRD);
      dailyTotals[key].totalUSD = Math.max(0, dailyTotals[key].totalUSD);
      dailyTotals[key].items = Math.max(0, dailyTotals[key].items);
      dailyTotals[key].creditLRD = round2(Math.max(0, dailyTotals[key].creditLRD));
      dailyTotals[key].creditUSD = round2(Math.max(0, dailyTotals[key].creditUSD));
      dailyTotals[key].creditPaymentsLRD = round2(Math.max(0, dailyTotals[key].creditPaymentsLRD));
      dailyTotals[key].creditPaymentsUSD = round2(Math.max(0, dailyTotals[key].creditPaymentsUSD));
    });

    Object.keys(storeTotals).forEach(key => {
      storeTotals[key].totalLRD = Math.max(0, storeTotals[key].totalLRD);
      storeTotals[key].totalUSD = Math.max(0, storeTotals[key].totalUSD);
      storeTotals[key].items = Math.max(0, storeTotals[key].items);
      storeTotals[key].creditLRD = round2(Math.max(0, storeTotals[key].creditLRD));
      storeTotals[key].creditUSD = round2(Math.max(0, storeTotals[key].creditUSD));
      storeTotals[key].creditPaymentsLRD = round2(Math.max(0, storeTotals[key].creditPaymentsLRD));
      storeTotals[key].creditPaymentsUSD = round2(Math.max(0, storeTotals[key].creditPaymentsUSD));
      storeTotals[key].outstandingCreditLRD = round2(Math.max(0, storeTotals[key].outstandingCreditLRD));
      storeTotals[key].outstandingCreditUSD = round2(Math.max(0, storeTotals[key].outstandingCreditUSD));
    });

    Object.keys(productTotals).forEach(key => {
      productTotals[key].totalLRD = Math.max(0, productTotals[key].totalLRD);
      productTotals[key].totalUSD = Math.max(0, productTotals[key].totalUSD);
    });

    overallTotals.totalLRD = Math.max(0, overallTotals.totalLRD);
    overallTotals.totalUSD = Math.max(0, overallTotals.totalUSD);
    overallTotals.totalItems = Math.max(0, overallTotals.totalItems);

    // Convert objects to arrays for response
    const dailyTotalsArray = Object.values(dailyTotals).sort((a, b) => new Date(b.date) - new Date(a.date));
    const productTotalsArray = Object.values(productTotals).sort((a, b) => b.quantitySold - a.quantitySold);
    const storeTotalsArray = Object.values(storeTotals).sort((a, b) => b.transactions - a.transactions);

    // Add store count to summary
    overallTotals.storeCount = Object.keys(storeTotals).length;

    res.json({
      summary: overallTotals,
      creditTotals,
      dailyTotals: dailyTotalsArray,
      productTotals: productTotalsArray,
      storeTotals: storeTotalsArray,
      recentTransactions: recentTransactions
    });
  } catch (error) {
    console.error('Error generating sales report:', error);
    res.status(500).json({ error: error.message });
  }
};

const getTopProducts = async (req, res) => {
  try {
    const { startDate, endDate, store } = req.query;
    const start = startDate ? new Date(startDate) : new Date(0);
    const end = endDate ? new Date(endDate) : new Date();
    end.setHours(23, 59, 59, 999);

    const topProducts = await Transaction.aggregate([
      {
        $match: {
          date: { $gte: start, $lte: end },
          store,
          type: 'sale'
        }
      },
      { $unwind: '$productsSold' },
      {
        $group: {
          _id: '$productsSold.product',
          totalQuantity: { $sum: '$productsSold.quantity' },
          totalSalesLRD: { $sum: '$totalLRD' },
          totalSalesUSD: { $sum: '$totalUSD' },
          transactions: { $sum: 1 }
        }
      },
      {
        $lookup: {
          from: 'products',
          localField: '_id',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $project: {
          _id: 1,
          item: '$product.item',
          totalQuantity: 1,
          totalSalesLRD: 1,
          totalSalesUSD: 1,
          transactions: 1
        }
      },
      { $sort: { totalQuantity: -1 } },
      { $limit: 10 }
    ]);

    res.json(topProducts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Handle product returns
const createReturnTransaction = async (req, res) => {
  try {
    const { 
      productsReturned, 
      currency, 
      store, 
      returnReason,
      originalTransactionId
    } = req.body;

    if (!store) {
      return res.status(400).json({ error: 'Store is required' });
    }

    if (!productsReturned || !Array.isArray(productsReturned) || productsReturned.length === 0) {
      return res.status(400).json({ error: 'At least one product must be returned' });
    }

    // Enhanced products with names and prices
    const enhancedProductsReturned = [];
    let totalLRD = 0;
    let totalUSD = 0;

    // Validate products and update inventory
    for (const item of productsReturned) {
      const product = await Product.findOne({ _id: item.product, store });
      if (!product) {
        return res.status(404).json({ error: `Product ${item.product} not found in store ${store}` });
      }

      // Validate quantity
      if (!item.quantity || item.quantity <= 0) {
        return res.status(400).json({ error: `Invalid quantity for product ${product.item}` });
      }

      // Update product quantity (add back to inventory)
      await Product.findByIdAndUpdate(
        item.product,
        { $inc: { pieces: item.quantity } }
      );

      // Calculate totals
      const itemTotalLRD = product.priceLRD * item.quantity;
      const itemTotalUSD = product.priceUSD * item.quantity;
      totalLRD += itemTotalLRD;
      totalUSD += itemTotalUSD;

      // Add enhanced product information
      enhancedProductsReturned.push({
        product: item.product,
        productName: product.item,
        quantity: item.quantity,
        priceAtSale: {
          USD: product.priceUSD,
          LRD: product.priceLRD
        }
      });
    }

    // Create return transaction
    const transaction = new Transaction({
      type: 'return',
      productsSold: enhancedProductsReturned, // Reusing productsSold field for returned products
      currency,
      store,
      totalLRD: totalLRD,
      totalUSD: totalUSD,
      returnReason: returnReason || 'No reason provided',
      originalTransaction: originalTransactionId || null
    });

    await transaction.save();

    await logAction({
      req,
      action: 'RETURN_CREATE',
      category: 'RETURNS',
      store,
      targetType: 'Transaction',
      targetId: transaction._id,
      summary: `Processed return of ${enhancedProductsReturned.length} item(s) (LRD ${Number(totalLRD || 0).toFixed(2)} / $${Number(totalUSD || 0).toFixed(2)})`,
      details: {
        transactionId: String(transaction._id),
        currency,
        totalLRD,
        totalUSD,
        returnReason: transaction.returnReason,
        originalTransactionId: originalTransactionId || null,
        items: enhancedProductsReturned.map((i) => ({
          productName: i.productName,
          quantity: i.quantity
        }))
      }
    });

    res.status(201).json(transaction);
  } catch (error) {
    console.error('Return transaction error:', error);
    res.status(400).json({ error: error.message });
  }
};

module.exports = {
  createTransaction,
  getTransactions,
  getTransactionById,
  getTransactionsByDate,
  getTransactionsByProduct,
  getTransactionsByDateRange,
  getSalesReport,
  getTopProducts,
  createReturnTransaction
};
