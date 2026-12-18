const express = require('express');
const router = express.Router();
const { createProduct, getProducts, getAllProducts, getProductShelves, getProductById, updateProduct, deleteProduct, deleteAllProducts, getInventorySummary, bulkUpdateProducts } = require('../controllers/productController');
const upload = require('../middleware/upload');

// Product routes will be added here

// Get inventory summary
router.get('/summary', getInventorySummary);

// Get distinct shelves summary for a store
router.get('/shelves', getProductShelves);

// Get all products
router.get('/', getProducts);



// Create a new product with image upload
router.post('/', upload.single('image'), createProduct);

// Bulk update products from Excel upload
router.post('/bulk-update', bulkUpdateProducts);

// Update a product with optional image upload
router.put('/:id', upload.single('image'), updateProduct);

// Get all products for a store (for Excel download)
router.get('/all', getAllProducts);

// Get a specific product
router.get('/:id', getProductById);

// Delete all products for a store
router.delete('/all', deleteAllProducts);

// Delete a product
router.delete('/:id', deleteProduct);

module.exports = router;
