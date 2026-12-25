const transactionModel = require("../models/transaction.model")
const ledgerModel = require("../models/ledger.model")
const accountModel = require("../models/account.model")
const emailService = require("../services/email.services")
const mongoose = require("mongoose")

/**
 * - Create a new transaction
 * THE 10-STEP TRANSFER FLOW:
     * 1. Validate request
     * 2. Validate idempotency key
     * 3. Check account status
     * 4. Derive sender balance from ledger
     * 5. Create transaction (PENDING)
     * 6. Create DEBIT ledger entry
     * 7. Create CREDIT ledger entry
     * 8. Mark transaction COMPLETED
     * 9. Commit MongoDB session
     * 10. Send email notification
 */

async function createTransaction(req, res) {

    /**
     * 1. Validate request
     */
    const { fromAccount, toAccount, amount, idempotencyKey } = req.body

    const numericAmount = Number(amount)
    if (!fromAccount || !toAccount || !amount || !idempotencyKey) {
        return res.status(400).json({
            message: "FromAccount, toAccount, amount and idempotencyKey are required"
        })
    }

    if (Number.isNaN(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({
            message: "Amount must be a positive number"
        })
    }

    if (fromAccount.toString() === toAccount.toString()) {
        return res.status(400).json({
            message: "fromAccount and toAccount cannot be the same"
        })
    }

    const fromUserAccount = await accountModel.findOne({
        _id: fromAccount,
    })

    const toUserAccount = await accountModel.findOne({
        _id: toAccount,
    })

    if (!fromUserAccount || !toUserAccount) {
        return res.status(400).json({
            message: "Invalid fromAccount or toAccount"
        })
    }

    if (fromUserAccount.user.toString() !== req.user._id.toString()) {
        return res.status(403).json({
            message: "You can only transfer funds from your own account"
        })
    }

    /**
     * 2. Validate idempotency key
     */

    const isTransactionAlreadyExists = await transactionModel.findOne({
        idempotencyKey: idempotencyKey
    })

    if (isTransactionAlreadyExists) {
        if (isTransactionAlreadyExists.status === "COMPLETED") {
            return res.status(200).json({
                message: "Transaction already processed",
                transaction: isTransactionAlreadyExists
            })

        }

        if (isTransactionAlreadyExists.status === "PENDING") {
            return res.status(200).json({
                message: "Transaction is still processing",
            })
        }

        if (isTransactionAlreadyExists.status === "FAILED") {
            return res.status(500).json({
                message: "Transaction processing failed, please retry"
            })
        }

        if (isTransactionAlreadyExists.status === "REVERSED") {
            return res.status(500).json({
                message: "Transaction was reversed, please retry"
            })
        }
    }

    /**
     * 3. Check account status
     */

    if (fromUserAccount.status !== "ACTIVE" || toUserAccount.status !== "ACTIVE") {
        return res.status(400).json({
            message: "Both fromAccount and toAccount must be ACTIVE to process transaction"
        })
    }

    /**
     * 4. Derive sender balance from ledger
     */
    const balance = await fromUserAccount.getBalance()

    if (balance < numericAmount) {
        return res.status(400).json({
            message: `Insufficient balance. Current balance is ${balance}. Requested amount is ${numericAmount}`
        })
    }

    let transaction
    let session
    try {
        /**
         * 5. Create transaction (PENDING)
         */
        session = await mongoose.startSession()
        session.startTransaction()

        transaction = (await transactionModel.create([ {
            fromAccount,
            toAccount,
            amount: numericAmount,
            idempotencyKey,
            status: "PENDING"
        } ], { session }))[ 0 ]

        await ledgerModel.create([ {
            account: fromAccount,
            amount: numericAmount,
            transaction: transaction._id,
            type: "DEBIT"
        } ], { session })

        await ledgerModel.create([ {
            account: toAccount,
            amount: numericAmount,
            transaction: transaction._id,
            type: "CREDIT"
        } ], { session })

        transaction = await transactionModel.findOneAndUpdate(
            { _id: transaction._id },
            { status: "COMPLETED" },
            { session, new: true }
        )

        await session.commitTransaction()
    } catch (error) {
        if (session) {
            await session.abortTransaction().catch(() => {})
        }

        if (transaction?._id) {
            await transactionModel.findOneAndUpdate(
                { _id: transaction._id },
                { status: "FAILED" }
            ).catch(() => null)
        }

        if (error?.code === 11000) {
            const existingTransaction = await transactionModel.findOne({ idempotencyKey })
            if (existingTransaction) {
                if (existingTransaction.status === "COMPLETED") {
                    return res.status(200).json({
                        message: "Transaction already processed",
                        transaction: existingTransaction
                    })
                }

                return res.status(409).json({
                    message: existingTransaction.status === "PENDING"
                        ? "Transaction is still processing"
                        : "Transaction processing failed, please retry"
                })
            }
        }

        console.error("Failed to create transaction:", error)
        emailService.sendTransactionFailureEmail(
            req.user.email,
            req.user.name,
            numericAmount,
            toAccount
        ).catch((emailError) => {
            console.error("Failed to send transaction failure email:", emailError.message)
        })

        return res.status(500).json({
            message: "Transaction could not be completed. Please retry",
        })
    } finally {
        if (session) {
            session.endSession()
        }
    }
    /**
     * 10. Send email notification
     */
    emailService.sendTransactionEmail(req.user.email, req.user.name, numericAmount, toAccount).catch((err) => {
        console.error("Failed to send transaction email:", err.message)
    })

    return res.status(201).json({
        message: "Transaction completed successfully",
        transaction: transaction
    })

}

async function createInitialFundsTransaction(req, res) {
    const { toAccount, amount, idempotencyKey } = req.body

    const numericAmount = Number(amount)
    if (!toAccount || !amount || !idempotencyKey) {
        return res.status(400).json({
            message: "toAccount, amount and idempotencyKey are required"
        })
    }

    if (Number.isNaN(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({
            message: "Amount must be a positive number"
        })
    }

    const toUserAccount = await accountModel.findOne({
        _id: toAccount,
    })

    if (!toUserAccount) {
        return res.status(400).json({
            message: "Invalid toAccount"
        })
    }

    const fromUserAccount = await accountModel.findOne({
        user: req.user._id
    })

    if (!fromUserAccount) {
        return res.status(400).json({
            message: "System user account not found"
        })
    }

    const existingTransaction = await transactionModel.findOne({ idempotencyKey })
    if (existingTransaction) {
        if (existingTransaction.status === "COMPLETED") {
            return res.status(200).json({
                message: "Initial funds transaction already processed",
                transaction: existingTransaction
            })
        }
        return res.status(existingTransaction.status === "PENDING" ? 200 : 409).json({
            message: existingTransaction.status === "PENDING"
                ? "Initial funds transaction is still processing"
                : "Initial funds transaction processing failed, please retry"
        })
    }

    if (toUserAccount.status !== "ACTIVE") {
        return res.status(400).json({
            message: "The destination account must be ACTIVE"
        })
    }

    let session
    let transaction
    try {
        session = await mongoose.startSession()
        session.startTransaction()

        transaction = new transactionModel({
            fromAccount: fromUserAccount._id,
            toAccount,
            amount: numericAmount,
            idempotencyKey,
            status: "PENDING"
        })
        await transaction.save({ session })

        await ledgerModel.create([ {
            account: fromUserAccount._id,
            amount: numericAmount,
            transaction: transaction._id,
            type: "DEBIT"
        } ], { session })

        await ledgerModel.create([ {
            account: toAccount,
            amount: numericAmount,
            transaction: transaction._id,
            type: "CREDIT"
        } ], { session })

        transaction.status = "COMPLETED"
        await transaction.save({ session })

        await session.commitTransaction()

        return res.status(201).json({
            message: "Initial funds transaction completed successfully",
            transaction
        })
    } catch (error) {
        if (session) {
            await session.abortTransaction().catch(() => {})
        }

        if (transaction?._id) {
            await transactionModel.findOneAndUpdate(
                { _id: transaction._id },
                { status: "FAILED" }
            ).catch(() => null)
        }

        if (error?.code === 11000) {
            const existing = await transactionModel.findOne({ idempotencyKey })
            if (existing) {
                return res.status(existing.status === "COMPLETED" ? 200 : 409).json({
                    message: existing.status === "COMPLETED"
                        ? "Initial funds transaction already processed"
                        : "Initial funds transaction could not be completed",
                    ...(existing.status === "COMPLETED" ? { transaction: existing } : {})
                })
            }
        }

        console.error("Failed to create initial funds transaction:", error)
        return res.status(500).json({
            message: "Initial funds transaction could not be completed"
        })
    } finally {
        if (session) {
            session.endSession()
        }
    }


}

async function getUserTransactions(req, res) {
    const accounts = await accountModel.find({ user: req.user._id }).select("_id")
    const accountIds = accounts.map((acc) => acc._id)

    if (accountIds.length === 0) {
        return res.status(200).json({
            transactions: []
        })
    }

    const transactions = await transactionModel
        .find({
            $or: [
                { fromAccount: { $in: accountIds } },
                { toAccount: { $in: accountIds } }
            ]
        })
        .sort({ createdAt: -1 })
        .limit(100)

    return res.status(200).json({
        transactions
    })
}

module.exports = {
    createTransaction,
    createInitialFundsTransaction,
    getUserTransactions
}
