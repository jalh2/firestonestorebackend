const path = require('path');
const readline = require('readline');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const Credit = require('../models/Credit');
const Creditor = require('../models/Creditor');
const Transaction = require('../models/Transaction');

const args = process.argv.slice(2);
const skipConfirm = args.includes('--yes') || args.includes('-y');
const isDryRun = args.includes('--dry-run');
const storeArg = args.find((a) => a.startsWith('--store='));
const targetStore = storeArg ? storeArg.split('=').slice(1).join('=').trim() : null;

const askConfirmation = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });

async function deleteAllCreditTransactions() {
  if (!process.env.MONGODB_URI) {
    console.error('Error: MONGODB_URI is not set in backend/.env');
    process.exit(1);
  }

  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected to MongoDB');

    const storeFilter = targetStore ? { store: targetStore } : {};
    if (targetStore) {
      console.log(`Scoping deletion to store: "${targetStore}"`);
    } else {
      console.log('Scoping deletion to ALL stores');
    }

    // Find all matching Credit documents and collect all linked Transaction IDs
    const credits = await Credit.find(storeFilter).select('_id transactionId paymentTransaction payments');
    const linkedTxIds = new Set();

    for (const credit of credits) {
      if (credit.transactionId) linkedTxIds.add(String(credit.transactionId));
      if (credit.paymentTransaction) linkedTxIds.add(String(credit.paymentTransaction));
      if (Array.isArray(credit.payments)) {
        for (const payment of credit.payments) {
          if (payment && payment.transaction) {
            linkedTxIds.add(String(payment.transaction));
          }
        }
      }
    }

    const txQuery = {
      ...storeFilter,
      $or: [
        { currency: 'CREDIT' },
        { creditId: { $ne: null } },
        ...(linkedTxIds.size > 0 ? [{ _id: { $in: Array.from(linkedTxIds) } }] : [])
      ]
    };

    const creditCount = credits.length;
    const txCount = await Transaction.countDocuments(txQuery);
    const creditorCount = await Creditor.countDocuments(storeFilter);

    console.log('\nSummary of changes:');
    console.log(`  - Credit documents to delete:      ${creditCount}`);
    console.log(`  - Credit transactions to delete:   ${txCount}`);
    console.log(`  - Creditor balances to reset to 0: ${creditorCount} (employees will be kept)`);

    if (creditCount === 0 && txCount === 0) {
      console.log('\nNo credit transactions found to delete.');
      if (creditorCount > 0 && !isDryRun) {
        const resetResult = await Creditor.updateMany(storeFilter, {
          $set: {
            creditBalanceLRD: 0,
            creditBalanceUSD: 0,
            totalCreditedLRD: 0,
            totalCreditedUSD: 0,
            totalPaidLRD: 0,
            creditCount: 0,
            unpaidCreditCount: 0,
            updatedAt: new Date()
          }
        });
        console.log(`Ensured ${resetResult.modifiedCount} creditor balance(s) are reset to 0.`);
      }
      return;
    }

    if (isDryRun) {
      console.log('\n[DRY RUN] No changes were made.');
      return;
    }

    if (!skipConfirm) {
      const answer = await askConfirmation(
        '\nThis will permanently delete these credit records and transactions. Type "yes" to proceed: '
      );
      if (answer !== 'yes') {
        console.log('Aborted. No changes were made.');
        return;
      }
    }

    const creditDeleteResult = await Credit.deleteMany(storeFilter);
    const txDeleteResult = await Transaction.deleteMany(txQuery);
    const creditorResetResult = await Creditor.updateMany(storeFilter, {
      $set: {
        creditBalanceLRD: 0,
        creditBalanceUSD: 0,
        totalCreditedLRD: 0,
        totalCreditedUSD: 0,
        totalPaidLRD: 0,
        creditCount: 0,
        unpaidCreditCount: 0,
        updatedAt: new Date()
      }
    });

    console.log('\nDone:');
    console.log(`  - Deleted Credit documents:      ${creditDeleteResult.deletedCount}`);
    console.log(`  - Deleted Credit transactions:   ${txDeleteResult.deletedCount}`);
    console.log(`  - Reset Creditor balances to 0:  ${creditorResetResult.modifiedCount}`);
  } catch (error) {
    console.error('Error deleting credit transactions:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
    console.log('MongoDB connection closed');
  }
}

deleteAllCreditTransactions();
