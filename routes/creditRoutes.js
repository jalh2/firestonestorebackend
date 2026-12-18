const express = require('express');
const router = express.Router();
const creditController = require('../controllers/creditController');

// Creditor / Employee credit account routes (defined before /:id)
router.post('/creditors/bulk', creditController.bulkCreateCreditors);
router.post('/creditors', creditController.createCreditor);
router.get('/creditors/search', creditController.searchCreditors);
router.get('/creditors', creditController.getCreditors);
router.get('/creditors/:creditorId', creditController.getCreditorById);
router.post('/creditors/:creditorId/pay', creditController.payCreditorBalance);

// Create a new credit
router.post('/', creditController.createCredit);

// Pay for a specific credit
router.post('/:id/pay', creditController.payCredit);

// Get credit payments (must come before /:id)
router.get('/payments', creditController.getCreditPayments);

// Get credit balance summary
router.get('/balance', creditController.getCreditBalance);

// Get all credits
router.get('/', creditController.getCredits);

// Get credits by date range
router.get('/range', creditController.getCreditsByDateRange);

// Get credits by customer name / ID
router.get('/customer', creditController.getCreditsByCustomer);

// Get a specific credit
router.get('/:id', creditController.getCreditById);

module.exports = router;
