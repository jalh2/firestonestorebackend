const Product = require('../models/Product');
const Transaction = require('../models/Transaction');
const CurrencyRate = require('../models/CurrencyRate');
const { logAction, computeFieldDiff } = require('../utils/auditLogger');

const AUDIT_PRODUCT_FIELDS = [
  'item',
  'measurement',
  'type',
  'category',
  'priceLRD',
  'priceUSD',
  'pieces',
  'cts',
  'barcode',
  'compartment',
  'shelve',
  'image'
];

const createProduct = async (req, res) => {
  try {
    const productData = {
      ...req.body,
      image: req.file ? `/uploads/${req.file.filename}` : null
    };

    // Ensure store is provided
    if (!productData.store) {
      throw new Error('Store is required');
    }

    // Get current exchange rate
    const rateDoc = await CurrencyRate.getRate();
    const exchangeRate = rateDoc.lrdToUsd;

    // Auto-calculate LRD price if USD price is provided
    if (productData.priceUSD) {
      productData.priceLRD = productData.priceUSD * exchangeRate;
    }

    // Calculate totals manually in case they're not provided
    if (productData.pieces && productData.priceLRD) {
      productData.totalLRD = productData.pieces * productData.priceLRD;
    }
    
    if (productData.pieces && productData.priceUSD) {
      productData.totalUSD = productData.pieces * productData.priceUSD;
    }

    const product = new Product(productData);
    await product.save();

    await logAction({
      req,
      action: 'PRODUCT_CREATE',
      category: 'INVENTORY',
      store: product.store,
      targetType: 'Product',
      targetId: product._id,
      summary: `Created product "${product.item}" (Pieces: ${product.pieces ?? 0}, Shelf: ${product.shelve || 'None'})`,
      details: {
        item: product.item,
        barcode: product.barcode || '',
        category: product.category || '',
        pieces: product.pieces ?? 0,
        priceUSD: product.priceUSD ?? 0,
        priceLRD: product.priceLRD ?? 0,
        shelve: product.shelve || '',
        compartment: product.compartment || ''
      }
    });

    res.status(201).json(product);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildShelveFilter = (shelveParam) => {
  if (shelveParam === undefined || shelveParam === null || shelveParam === '' || shelveParam === 'all') {
    return null;
  }
  if (shelveParam === '__BLANK__') {
    return {
      $or: [
        { shelve: { $exists: false } },
        { shelve: null },
        { shelve: /^\s*$/ }
      ]
    };
  }
  const trimmed = String(shelveParam).trim();
  if (!trimmed) {
    return {
      $or: [
        { shelve: { $exists: false } },
        { shelve: null },
        { shelve: /^\s*$/ }
      ]
    };
  }
  return { shelve: new RegExp(`^\\s*${escapeRegex(trimmed)}\\s*$`) };
};

const getProductShelves = async (req, res) => {
  try {
    const { store } = req.query;
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const aggregated = await Product.aggregate([
      { $match: { store } },
      {
        $project: {
          trimmedShelve: {
            $trim: {
              input: {
                $cond: [
                  { $eq: [{ $type: '$shelve' }, 'string'] },
                  '$shelve',
                  ''
                ]
              }
            }
          },
          effectiveTotalLRD: {
            $ifNull: [
              '$totalLRD',
              { $multiply: [{ $ifNull: ['$pieces', 0] }, { $ifNull: ['$priceLRD', 0] }] }
            ]
          },
          effectiveTotalUSD: {
            $ifNull: [
              '$totalUSD',
              { $multiply: [{ $ifNull: ['$pieces', 0] }, { $ifNull: ['$priceUSD', 0] }] }
            ]
          }
        }
      },
      {
        $group: {
          _id: '$trimmedShelve',
          count: { $sum: 1 },
          totalLRD: { $sum: '$effectiveTotalLRD' },
          totalUSD: { $sum: '$effectiveTotalUSD' }
        }
      }
    ]);

    let blank = {
      shelve: '__BLANK__',
      count: 0,
      totalLRD: 0,
      totalUSD: 0
    };

    const shelves = [];
    for (const row of aggregated) {
      const entry = {
        shelve: row._id || '__BLANK__',
        count: row.count || 0,
        totalLRD: Number((row.totalLRD || 0).toFixed(2)),
        totalUSD: Number((row.totalUSD || 0).toFixed(2))
      };
      if (!row._id) {
        blank = entry;
      } else {
        shelves.push(entry);
      }
    }

    shelves.sort((a, b) =>
      a.shelve.localeCompare(b.shelve, undefined, { numeric: true, sensitivity: 'base' })
    );

    res.json({
      shelves,
      blank,
      totalShelves: shelves.length
    });
  } catch (error) {
    console.error('Error in getProductShelves:', error);
    res.status(500).json({ error: error.message });
  }
};

const getAllProducts = async (req, res) => {
  try {
    const { store, shelve } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    const shelveFilter = buildShelveFilter(shelve);
    const query = shelveFilter ? { $and: [{ store }, shelveFilter] } : { store };

    // The 'store' in the Product model is the ObjectId of the user/store owner.
    // We assume the `store` query param is this ID.
    const products = await Product.find(query).sort({ createdAt: -1 });
    
    res.json(products);
  } catch (error) {
    console.error('Error in getAllProducts:', error);
    res.status(500).json({ 
      message: 'An error occurred while fetching all products.',
      error: error.message 
    });
  }
};

const getProducts = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const store = req.query.store;
    const lowStock = req.query.lowStock === 'true';
    const barcode = req.query.barcode;
    const search = req.query.search || '';
    const shelve = req.query.shelve;
    const skip = (page - 1) * limit;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    // Build composable query
    const andConditions = [{ store }];
    const shelveFilter = buildShelveFilter(shelve);
    if (shelveFilter) {
      andConditions.push(shelveFilter);
    }

    if (search) {
      andConditions.push({
        $or: [
          { item: { $regex: search, $options: 'i' } },
          { category: { $regex: search, $options: 'i' } },
          { barcode: { $regex: search, $options: 'i' } },
          { compartment: { $regex: search, $options: 'i' } },
          { shelve: { $regex: search, $options: 'i' } },
        ],
      });
    }

    if (lowStock) {
      andConditions.push({ pieces: { $lte: 7 } });
    }

    if (barcode) {
      andConditions.push({ barcode });
    }

    const query = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };

    // Get total count for pagination with store filter
    const totalCount = await Product.countDocuments(query);
    const totalPages = Math.ceil(totalCount / limit);

    // Get paginated products for specific store
    const products = await Product.find(query)
      .sort({ createdAt: -1 })
      .skip(lowStock || barcode ? 0 : skip) // Skip pagination for low stock items or barcode search
      .limit(lowStock || barcode ? 100 : limit); // Use higher limit for low stock items or barcode search
    
    // Efficiently fetch transactions for all products in the current page
    const productIds = products.map(p => p._id);
    const transactions = await Transaction.find({
      'productsSold.product': { $in: productIds },
      type: 'sale'
    });

    // Create a map for quick lookup of sales data per product
    const salesDataMap = new Map();
    transactions.forEach(transaction => {
      transaction.productsSold.forEach(p => {
        const productId = p.product.toString();
        if (productIds.some(id => id.toString() === productId)) {
          if (!salesDataMap.has(productId)) {
            salesDataMap.set(productId, { totalSalesLRD: 0, totalSalesUSD: 0, totalQuantitySold: 0 });
          }
          const data = salesDataMap.get(productId);
          data.totalQuantitySold += p.quantity;
          if (transaction.currency === 'LRD') {
            data.totalSalesLRD += p.quantity * p.price;
          } else {
            data.totalSalesUSD += p.quantity * p.price;
          }
        }
      });
    });

    // Combine products with their sales data
    const productsWithTotals = products.map(product => {
      const salesData = salesDataMap.get(product._id.toString()) || { totalSalesLRD: 0, totalSalesUSD: 0, totalQuantitySold: 0 };
      return {
        ...product.toObject(),
        ...salesData
      };
    });

    // For special queries like low stock or barcode, return a simple array
    // as the frontend may not expect a paginated structure for these.
    if (lowStock || barcode) {
      res.json({ products: productsWithTotals });
    } else {
      // For standard queries, return the full paginated structure
      res.json({
        products: productsWithTotals,
        pagination: {
          currentPage: page,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
          totalItems: totalCount
        }
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getProductById = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // Get transactions for this product
    const transactions = await Transaction.find({
      'productsSold.product': product._id,
      type: 'sale'
    });

    let totalSalesLRD = 0;
    let totalSalesUSD = 0;
    let totalQuantitySold = 0;

    transactions.forEach(transaction => {
      const productSold = transaction.productsSold.find(
        p => p.product.toString() === product._id.toString()
      );
      if (productSold) {
        totalQuantitySold += productSold.quantity;
        if (transaction.currency === 'LRD') {
          totalSalesLRD += productSold.quantity * productSold.price;
        } else {
          totalSalesUSD += productSold.quantity * productSold.price;
        }
      }
    });

    res.json({
      ...product.toObject(),
      totalSalesLRD,
      totalSalesUSD,
      totalQuantitySold
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const updateProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = { ...req.body };

    const existingProduct = await Product.findById(id).lean();
    if (!existingProduct) {
      return res.status(404).json({ message: 'Product not found' });
    }
    
    // Get current exchange rate
    const rateDoc = await CurrencyRate.getRate();
    const exchangeRate = rateDoc.lrdToUsd;

    // Auto-calculate LRD price if USD price is being updated
    if (updates.priceUSD !== undefined) {
      updates.priceLRD = updates.priceUSD * exchangeRate;
    }

    // Calculate totals if pieces or prices are being updated
    if ((updates.pieces || updates.priceLRD) && (updates.pieces !== undefined || updates.priceLRD !== undefined)) {
      const pieces = updates.pieces !== undefined ? updates.pieces : existingProduct.pieces;
      const priceLRD = updates.priceLRD !== undefined ? updates.priceLRD : existingProduct.priceLRD;
      
      if (pieces && priceLRD) {
        updates.totalLRD = pieces * priceLRD;
      }
    }
    
    if ((updates.pieces || updates.priceUSD) && (updates.pieces !== undefined || updates.priceUSD !== undefined)) {
      const pieces = updates.pieces !== undefined ? updates.pieces : existingProduct.pieces;
      const priceUSD = updates.priceUSD !== undefined ? updates.priceUSD : existingProduct.priceUSD;
      
      if (pieces && priceUSD) {
        updates.totalUSD = pieces * priceUSD;
      }
    }
    
    const product = await Product.findByIdAndUpdate(
      id,
      updates,
      { new: true, runValidators: true }
    );

    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    const changes = computeFieldDiff(existingProduct, product.toObject ? product.toObject() : product, AUDIT_PRODUCT_FIELDS);
    const changedKeys = Object.keys(changes);

    await logAction({
      req,
      action: 'PRODUCT_UPDATE',
      category: 'INVENTORY',
      store: product.store,
      targetType: 'Product',
      targetId: product._id,
      summary: changedKeys.length > 0
        ? `Updated product "${product.item}" (${changedKeys.join(', ')})`
        : `Updated product "${product.item}"`,
      details: {
        item: product.item,
        changedFields: changedKeys,
        changes
      }
    });

    res.json(product);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

const updateProductInventory = async (req, res) => {
  try {
    const updateData = {
      ...req.body
    };

    const existingProduct = await Product.findById(req.params.id).lean();
    if (!existingProduct) {
      return res.status(404).json({ error: 'Product not found' });
    }

    if (req.file) {
      updateData.image = `/uploads/${req.file.filename}`;
    }

    // Calculate totals if pieces or prices are being updated
    if ((updateData.pieces || updateData.priceLRD) && (updateData.pieces !== undefined || updateData.priceLRD !== undefined)) {
      const pieces = updateData.pieces !== undefined ? updateData.pieces : existingProduct.pieces;
      const priceLRD = updateData.priceLRD !== undefined ? updateData.priceLRD : existingProduct.priceLRD;
      
      if (pieces && priceLRD) {
        updateData.totalLRD = pieces * priceLRD;
      }
    }
    
    if ((updateData.pieces || updateData.priceUSD) && (updateData.pieces !== undefined || updateData.priceUSD !== undefined)) {
      const pieces = updateData.pieces !== undefined ? updateData.pieces : existingProduct.pieces;
      const priceUSD = updateData.priceUSD !== undefined ? updateData.priceUSD : existingProduct.priceUSD;
      
      if (pieces && priceUSD) {
        updateData.totalUSD = pieces * priceUSD;
      }
    }

    const product = await Product.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true }
    );

    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const changes = computeFieldDiff(existingProduct, product.toObject ? product.toObject() : product, AUDIT_PRODUCT_FIELDS);
    const changedKeys = Object.keys(changes);

    await logAction({
      req,
      action: 'PRODUCT_UPDATE',
      category: 'INVENTORY',
      store: product.store,
      targetType: 'Product',
      targetId: product._id,
      summary: changedKeys.length > 0
        ? `Updated inventory product "${product.item}" (${changedKeys.join(', ')})`
        : `Updated inventory product "${product.item}"`,
      details: {
        item: product.item,
        changedFields: changedKeys,
        changes
      }
    });

    res.json(product);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

const deleteProduct = async (req, res) => {
  try {
    const product = await Product.findByIdAndDelete(req.params.id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    await logAction({
      req,
      action: 'PRODUCT_DELETE',
      category: 'INVENTORY',
      store: product.store,
      targetType: 'Product',
      targetId: product._id,
      summary: `Deleted product "${product.item}" (Pieces: ${product.pieces ?? 0})`,
      details: {
        item: product.item,
        barcode: product.barcode || '',
        category: product.category || '',
        pieces: product.pieces ?? 0,
        priceUSD: product.priceUSD ?? 0,
        priceLRD: product.priceLRD ?? 0,
        shelve: product.shelve || '',
        compartment: product.compartment || ''
      }
    });

    res.json({ message: 'Product deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const deleteAllProducts = async (req, res) => {
  try {
    const { store } = req.query;
    
    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    // Delete all products for the specified store
    const result = await Product.deleteMany({ store });

    await logAction({
      req,
      action: 'PRODUCTS_DELETE_ALL',
      category: 'INVENTORY',
      store,
      targetType: 'Store',
      targetId: store,
      summary: `Deleted all ${result.deletedCount} products for store "${store}"`,
      details: {
        store,
        deletedCount: result.deletedCount
      }
    });
    
    res.status(200).json({ 
      message: 'All products deleted successfully', 
      deletedCount: result.deletedCount 
    });
  } catch (error) {
    console.error('Error deleting all products:', error);
    res.status(500).json({ error: 'Failed to delete products' });
  }
};

const getInventorySummary = async (req, res) => {
  try {
    const { store } = req.query;

    if (!store) {
      return res.status(400).json({ error: 'Store parameter is required' });
    }

    // Get all products for the store
    const products = await Product.find({ store });
    
    // Log the query and results for debugging
    console.log(`Inventory summary for store: ${store}`);
    console.log(`Found ${products.length} products`);
    
    // Calculate inventory totals
    let totalInventoryLRD = 0;
    let totalInventoryUSD = 0;
    let totalItems = products.length;
    
    products.forEach(product => {
      if (product.totalLRD) {
        totalInventoryLRD += product.totalLRD;
      } else if (product.pieces && product.priceLRD) {
        totalInventoryLRD += product.pieces * product.priceLRD;
      }
      
      if (product.totalUSD) {
        totalInventoryUSD += product.totalUSD;
      } else if (product.pieces && product.priceUSD) {
        totalInventoryUSD += product.pieces * product.priceUSD;
      }
    });
    
    // Get all sales transactions for the store
    const salesTransactions = await Transaction.find({ 
      store,
      type: 'sale'
    }).populate('productsSold.product');
    
    // Get all return transactions for the store
    const returnTransactions = await Transaction.find({
      store,
      type: 'return'
    }).populate('productsSold.product');
    
    // Calculate sales totals
    let totalSalesLRD = 0;
    let totalSalesUSD = 0;
    
    // Add sales
    salesTransactions.forEach(transaction => {
      // If the transaction has a totalLRD or totalUSD field, use that directly
      if (transaction.currency === 'LRD' && transaction.totalLRD) {
        totalSalesLRD += transaction.totalLRD;
      } else if (transaction.currency === 'USD' && transaction.totalUSD) {
        totalSalesUSD += transaction.totalUSD;
      } else {
        // Otherwise calculate from the productsSold array
        transaction.productsSold.forEach(item => {
          if (transaction.currency === 'LRD') {
            // Use the price field if available, otherwise calculate from priceAtSale
            const price = item.price || item.priceAtSale?.LRD || 0;
            totalSalesLRD += item.quantity * price;
          } else {
            const price = item.price || item.priceAtSale?.USD || 0;
            totalSalesUSD += item.quantity * price;
          }
        });
      }
    });
    
    // Subtract returns
    returnTransactions.forEach(transaction => {
      // If the transaction has a totalLRD or totalUSD field, use that directly
      if (transaction.currency === 'LRD' && transaction.totalLRD) {
        totalSalesLRD -= transaction.totalLRD;
      } else if (transaction.currency === 'USD' && transaction.totalUSD) {
        totalSalesUSD -= transaction.totalUSD;
      } else {
        // Otherwise calculate from the productsSold array (which contains returned products)
        transaction.productsSold.forEach(item => {
          if (transaction.currency === 'LRD') {
            // Use the price field if available, otherwise calculate from priceAtSale
            const price = item.price || item.priceAtSale?.LRD || 0;
            totalSalesLRD -= item.quantity * price;
          } else {
            const price = item.price || item.priceAtSale?.USD || 0;
            totalSalesUSD -= item.quantity * price;
          }
        });
      }
    });
    
    // Ensure sales totals are not negative
    totalSalesLRD = Math.max(0, totalSalesLRD);
    totalSalesUSD = Math.max(0, totalSalesUSD);
    
    res.json({
      totalInventoryLRD,
      totalInventoryUSD,
      totalSalesLRD,
      totalSalesUSD,
      totalItems
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const UPDATABLE_PRODUCT_FIELDS = [
  'item',
  'category',
  'measurement',
  'type',
  'priceUSD',
  'priceLRD',
  'pieces',
  'cts',
  'barcode',
  'shelve',
  'compartment'
];

const NUMERIC_PRODUCT_FIELDS = new Set(['priceUSD', 'priceLRD', 'pieces', 'cts']);

const parseNumericField = (value, field) => {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  return field === 'pieces' ? Math.round(num) : num;
};

const sanitizeFieldValue = (field, rawValue) => {
  if (NUMERIC_PRODUCT_FIELDS.has(field)) {
    const parsed = parseNumericField(rawValue, field);
    return parsed !== undefined ? parsed : 0;
  }
  if (rawValue === undefined || rawValue === null) return '';
  return String(rawValue).trim();
};

// Bulk create/update products from Excel upload with selective field updates
const bulkUpdateProducts = async (req, res) => {
  try {
    const {
      products,
      store: requestStore,
      mode = 'upsert',
      matchBy = 'item',
      selectedFields,
      autoCalcLRDFromUSD = true
    } = req.body;

    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Invalid or empty products array' });
    }

    if (!['update', 'create', 'upsert'].includes(mode)) {
      return res.status(400).json({ error: 'Invalid mode. Must be "update", "create", or "upsert".' });
    }

    if (!['item', 'barcode'].includes(matchBy)) {
      return res.status(400).json({ error: 'Invalid matchBy. Must be "item" or "barcode".' });
    }

    const matchKeyField = matchBy === 'barcode' ? 'barcode' : 'item';
    let effectiveSelectedFields = null;

    if (Array.isArray(selectedFields)) {
      effectiveSelectedFields = [...new Set(selectedFields)]
        .filter((f) => UPDATABLE_PRODUCT_FIELDS.includes(f) && f !== matchKeyField);
    }

    if (mode === 'update') {
      if (!effectiveSelectedFields || effectiveSelectedFields.length === 0) {
        return res.status(400).json({
          error: 'Please select at least one updatable field in update mode.'
        });
      }
    }

    const results = {
      updated: 0,
      created: 0,
      skipped: 0,
      errors: 0,
      details: []
    };

    // Get current exchange rate
    const rateDoc = await CurrencyRate.getRate();
    const exchangeRate = rateDoc.lrdToUsd;

    for (const row of products) {
      const rowStore = (row.store || requestStore || '').toString().trim();
      const rowItemName = row.item !== undefined && row.item !== null ? String(row.item).trim() : '';
      const rowBarcode = row.barcode !== undefined && row.barcode !== null ? String(row.barcode).trim() : '';
      const rowLabel = rowItemName || rowBarcode || 'Unknown';

      try {
        if (!rowStore) {
          throw new Error('Store is required');
        }

        // Look up existing product by chosen match key
        let existingProduct = null;
        if (matchBy === 'barcode') {
          if (!rowBarcode) {
            throw new Error('Barcode is required to match product');
          }
          existingProduct = await Product.findOne({
            store: rowStore,
            barcode: rowBarcode
          });
        } else {
          if (!rowItemName) {
            throw new Error('Item name is required');
          }
          existingProduct = await Product.findOne({
            store: rowStore,
            item: { $regex: new RegExp(`^${escapeRegex(rowItemName)}$`, 'i') }
          });
        }

        if (mode === 'update') {
          if (!existingProduct) {
            results.skipped++;
            results.details.push({
              item: rowLabel,
              status: 'skipped',
              reason: `Not found by ${matchBy}`
            });
            continue;
          }

          const updatePayload = {};
          const updatedFields = [];

          for (const field of effectiveSelectedFields) {
            updatePayload[field] = sanitizeFieldValue(field, row[field]);
            updatedFields.push(field);
          }

          // Only auto-recalculate priceLRD when priceUSD is selected, priceLRD is not explicitly selected, and toggle is enabled
          if (
            effectiveSelectedFields.includes('priceUSD') &&
            !effectiveSelectedFields.includes('priceLRD') &&
            autoCalcLRDFromUSD &&
            Number.isFinite(updatePayload.priceUSD)
          ) {
            updatePayload.priceLRD = Number((updatePayload.priceUSD * exchangeRate).toFixed(2));
            updatedFields.push('priceLRD');
          }

          // Recalculate totals using merged (new or existing DB) values when pieces or prices change
          const piecesChanged = updatePayload.pieces !== undefined;
          const priceLRDChanged = updatePayload.priceLRD !== undefined;
          const priceUSDChanged = updatePayload.priceUSD !== undefined;

          if (piecesChanged || priceLRDChanged || priceUSDChanged) {
            const finalPieces = piecesChanged ? updatePayload.pieces : (Number(existingProduct.pieces) || 0);

            if (piecesChanged || priceLRDChanged) {
              const finalPriceLRD = priceLRDChanged ? updatePayload.priceLRD : (Number(existingProduct.priceLRD) || 0);
              updatePayload.totalLRD = Number((finalPieces * finalPriceLRD).toFixed(2));
            }

            if (piecesChanged || priceUSDChanged) {
              const finalPriceUSD = priceUSDChanged ? updatePayload.priceUSD : (Number(existingProduct.priceUSD) || 0);
              updatePayload.totalUSD = Number((finalPieces * finalPriceUSD).toFixed(2));
            }
          }

          const updatedProduct = await Product.findByIdAndUpdate(
            existingProduct._id,
            { $set: updatePayload },
            { new: true, runValidators: true }
          );

          results.updated++;
          results.details.push({
            item: updatedProduct.item,
            status: 'updated',
            id: updatedProduct._id,
            updatedFields
          });
        } else if (mode === 'create') {
          if (!rowItemName) {
            throw new Error('Item name is required to create a product');
          }

          // Check existing by item+store to avoid duplicate key error even if matchBy was barcode
          const duplicateByItem = existingProduct || await Product.findOne({
            store: rowStore,
            item: { $regex: new RegExp(`^${escapeRegex(rowItemName)}$`, 'i') }
          });

          if (duplicateByItem) {
            results.skipped++;
            results.details.push({
              item: rowItemName,
              status: 'skipped',
              reason: 'Product already exists'
            });
            continue;
          }

          const createPayload = {
            store: rowStore,
            item: rowItemName,
            category: sanitizeFieldValue('category', row.category),
            measurement: sanitizeFieldValue('measurement', row.measurement),
            type: sanitizeFieldValue('type', row.type),
            barcode: rowBarcode,
            shelve: sanitizeFieldValue('shelve', row.shelve),
            compartment: sanitizeFieldValue('compartment', row.compartment),
            pieces: sanitizeFieldValue('pieces', row.pieces),
            priceUSD: sanitizeFieldValue('priceUSD', row.priceUSD),
            priceLRD: sanitizeFieldValue('priceLRD', row.priceLRD),
            cts: sanitizeFieldValue('cts', row.cts)
          };

          if (autoCalcLRDFromUSD && createPayload.priceUSD > 0 && (!row.priceLRD || Number(row.priceLRD) === 0)) {
            createPayload.priceLRD = Number((createPayload.priceUSD * exchangeRate).toFixed(2));
          }

          createPayload.totalLRD = Number((createPayload.pieces * createPayload.priceLRD).toFixed(2));
          createPayload.totalUSD = Number((createPayload.pieces * createPayload.priceUSD).toFixed(2));

          const newProduct = new Product(createPayload);
          await newProduct.save();

          results.created++;
          results.details.push({
            item: newProduct.item,
            status: 'created',
            id: newProduct._id
          });
        } else {
          // upsert mode (backward compatible + supports selective fields on existing products)
          if (existingProduct) {
            const fieldsToApply = (effectiveSelectedFields && effectiveSelectedFields.length > 0)
              ? effectiveSelectedFields
              : UPDATABLE_PRODUCT_FIELDS.filter((f) => f !== matchKeyField && row[f] !== undefined);

            const updatePayload = {};
            const updatedFields = [];

            for (const field of fieldsToApply) {
              updatePayload[field] = sanitizeFieldValue(field, row[field]);
              updatedFields.push(field);
            }

            if (
              fieldsToApply.includes('priceUSD') &&
              !fieldsToApply.includes('priceLRD') &&
              autoCalcLRDFromUSD &&
              Number.isFinite(updatePayload.priceUSD)
            ) {
              updatePayload.priceLRD = Number((updatePayload.priceUSD * exchangeRate).toFixed(2));
              updatedFields.push('priceLRD');
            }

            const finalPieces = updatePayload.pieces !== undefined ? updatePayload.pieces : (Number(existingProduct.pieces) || 0);
            if (updatePayload.pieces !== undefined || updatePayload.priceLRD !== undefined) {
              const finalPriceLRD = updatePayload.priceLRD !== undefined ? updatePayload.priceLRD : (Number(existingProduct.priceLRD) || 0);
              updatePayload.totalLRD = Number((finalPieces * finalPriceLRD).toFixed(2));
            }
            if (updatePayload.pieces !== undefined || updatePayload.priceUSD !== undefined) {
              const finalPriceUSD = updatePayload.priceUSD !== undefined ? updatePayload.priceUSD : (Number(existingProduct.priceUSD) || 0);
              updatePayload.totalUSD = Number((finalPieces * finalPriceUSD).toFixed(2));
            }

            const updatedProduct = await Product.findByIdAndUpdate(
              existingProduct._id,
              { $set: updatePayload },
              { new: true, runValidators: true }
            );

            results.updated++;
            results.details.push({
              item: updatedProduct.item,
              status: 'updated',
              id: updatedProduct._id,
              updatedFields
            });
          } else {
            if (!rowItemName) {
              throw new Error('Item name is required to create a product');
            }

            const createPayload = {
              store: rowStore,
              item: rowItemName,
              category: sanitizeFieldValue('category', row.category),
              measurement: sanitizeFieldValue('measurement', row.measurement),
              type: sanitizeFieldValue('type', row.type),
              barcode: rowBarcode,
              shelve: sanitizeFieldValue('shelve', row.shelve),
              compartment: sanitizeFieldValue('compartment', row.compartment),
              pieces: sanitizeFieldValue('pieces', row.pieces),
              priceUSD: sanitizeFieldValue('priceUSD', row.priceUSD),
              priceLRD: sanitizeFieldValue('priceLRD', row.priceLRD),
              cts: sanitizeFieldValue('cts', row.cts)
            };

            if (autoCalcLRDFromUSD && createPayload.priceUSD > 0 && (!row.priceLRD || Number(row.priceLRD) === 0)) {
              createPayload.priceLRD = Number((createPayload.priceUSD * exchangeRate).toFixed(2));
            }

            createPayload.totalLRD = Number((createPayload.pieces * createPayload.priceLRD).toFixed(2));
            createPayload.totalUSD = Number((createPayload.pieces * createPayload.priceUSD).toFixed(2));

            const newProduct = new Product(createPayload);
            await newProduct.save();

            results.created++;
            results.details.push({
              item: newProduct.item,
              status: 'created',
              id: newProduct._id
            });
          }
        }
      } catch (error) {
        results.errors++;
        results.details.push({
          item: rowLabel,
          status: 'error',
          error: error.message
        });
      }
    }

    await logAction({
      req,
      action: 'PRODUCTS_BULK_UPLOAD',
      category: 'INVENTORY',
      store: requestStore || products[0]?.store || req.actor?.store || '',
      targetType: 'ProductBatch',
      targetId: `${mode}:${products.length}`,
      summary: `Excel bulk ${mode}: ${results.updated} updated, ${results.created} created, ${results.skipped} skipped, ${results.errors} errors`,
      details: {
        mode,
        matchBy,
        selectedFields: effectiveSelectedFields,
        autoCalcLRDFromUSD,
        totalRows: products.length,
        updated: results.updated,
        created: results.created,
        skipped: results.skipped,
        errors: results.errors
      },
      status: results.errors > 0 && results.updated === 0 && results.created === 0 ? 'FAILURE' : 'SUCCESS'
    });

    res.status(200).json(results);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  createProduct,
  getProducts,
  getAllProducts,
  getProductShelves,
  getProductById,
  updateProduct,
  updateProductInventory,
  deleteProduct,
  deleteAllProducts,
  getInventorySummary,
  bulkUpdateProducts
};
