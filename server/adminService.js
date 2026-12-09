// Admin Service for Payments, Players, Agents, and House Management
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const { parseEthiopianSms } = require('./smsParser');
const database = require('./database');

const WALLET_KW = ['telebirr', 'cbe_birr', 'cbebirr', 'ebirr', 'e_birr', 'mpesa', 'amole', 'kacha', 'wallet', 'agent_direct'];

class AdminService {
  constructor(gameEngine) {
    this.gameEngine = gameEngine;
    this.bankService = null;
    this.adminToken = process.env.ADMIN_TOKEN || 'afro_admin_secret_token_2026';
    this.adminPin = process.env.ADMIN_PIN || 'admin123';
    const savedWithdrawalCut = database.getSetting('withdrawal_cut_percent');
    this.withdrawalCutPercent = Number(savedWithdrawalCut ?? 10);
    if (savedWithdrawalCut === undefined) database.setSetting('withdrawal_cut_percent', this.withdrawalCutPercent);

    this.dataDir = path.join(__dirname, 'data');
    this.txFile = path.join(this.dataDir, 'transactions.json');
    this.agentsFile = path.join(this.dataDir, 'agents.json');
    this.receiptsFile = path.join(this.dataDir, 'verified_receipts.json');

    // Ensure data directory exists
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch (e) {}

    // Load Transactions from disk (persistent - never lost on server restart!)
    this.transactions = [];
    try {
      if (fs.existsSync(this.txFile)) {
        this.transactions = JSON.parse(fs.readFileSync(this.txFile, 'utf8'));
      } else {
        // No fake data! Real transactions only.
        this.transactions = [];
        this.saveTransactions();
      }
    } catch (e) {
      this.transactions = [];
    }

    // Load Verified Incoming SMS Receipts from disk
    this.verifiedReceipts = [];
    try {
      if (fs.existsSync(this.receiptsFile)) {
        this.verifiedReceipts = JSON.parse(fs.readFileSync(this.receiptsFile, 'utf8'));
      } else {
        this.verifiedReceipts = [];
        this.saveVerifiedReceipts();
      }
    } catch (e) {
      this.verifiedReceipts = [];
    }

    // Load Agents from disk
    this.agents = [];
    try {
      if (fs.existsSync(this.agentsFile)) {
        this.agents = JSON.parse(fs.readFileSync(this.agentsFile, 'utf8'));
      }
      if (!this.agents || this.agents.length === 0) {
        this.agents = [
          {
            id: 'agent_1',
            name: 'Bole Medhanealem Agent',
            phone: '0921828049',
            bankName: 'Telebirr & CBE Birr',
            accountNumber: '100205081953',
            telegramUsername: 'bole_afro_agent',
            pin: '1234',
            commissionRate: 7, // 7%
            balance: 5000, // Float balance
            totalPlayersOnboarded: 0,
            totalDepositsHandled: 0,
            totalCommissionEarned: 0,
            status: 'active',
            createdAt: new Date().toISOString().split('T')[0],
          },
          {
            id: 'agent_2',
            name: 'Main Cashier Agent',
            phone: '0921828049',
            bankName: 'Telebirr & CBE Birr',
            accountNumber: '1000205081953',
            telegramUsername: 'afro_cashier_agent',
            pin: '1234',
            commissionRate: 7,
            balance: 5000,
            totalPlayersOnboarded: 0,
            totalDepositsHandled: 0,
            totalCommissionEarned: 0,
            status: 'active',
            createdAt: new Date().toISOString().split('T')[0],
          },
        ];
        this.saveAgents();
      } else {
        if (!this.agents.some((a) => a.phone === '0921828049' && a.name === 'Main Cashier Agent')) {
          this.agents.push({
            id: 'agent_2',
            name: 'Main Cashier Agent',
            phone: '0921828049',
            bankName: 'Telebirr & CBE Birr',
            accountNumber: '1000205081953',
            telegramUsername: 'afro_cashier_agent',
            pin: '1234',
            commissionRate: 7,
            balance: 5000,
            totalPlayersOnboarded: 0,
            totalDepositsHandled: 0,
            totalCommissionEarned: 0,
            status: 'active',
            createdAt: new Date().toISOString().split('T')[0],
          });
          this.saveAgents();
        }
      }

      // Ensure all tracking fields and structured paymentAccounts exist on each agent
      this.agents = this.agents.map((a) => this.normalizeAgentRecord(a, []));
    } catch (e) {
      this.agents = [];
    }
  }

  setWithdrawalCutPercent(cutPercent) {
    this.withdrawalCutPercent = Number(cutPercent);
    database.setSetting('withdrawal_cut_percent', this.withdrawalCutPercent);
    return this.withdrawalCutPercent;
  }

  setBankService(bankService) {
    this.bankService = bankService;
    if (this.bankService && Array.isArray(this.bankService.banks)) {
      this.agents = this.agents.map((a) => this.normalizeAgentRecord(a, this.bankService.banks));
      this.saveAgents();
    }
  }

  isMobilePhoneFormat(val) {
    const clean = String(val || '').trim().replace(/\s+/g, '');
    return /^(?:\+?251|0)[79]\d{8}$/.test(clean);
  }

  isBankAccountFormat(val) {
    const clean = String(val || '').trim().replace(/\s+/g, '');
    return /^\d{8,18}$/.test(clean) && !this.isMobilePhoneFormat(clean);
  }

  inferTxRailType(tx) {
    if (!tx) return 'bank';
    if (tx.railType === 'wallet' || tx.railType === 'bank') return tx.railType;
    if (this.bankService && Array.isArray(this.bankService.banks)) {
      const matched = this.bankService.banks.find(
        (b) => b.id === tx.bankId || b.name?.toLowerCase() === String(tx.provider || tx.bankName || '').toLowerCase()
      );
      if (matched) return this.bankService.inferRailType(matched);
    }
    const hay = `${tx.bankId || ''} ${tx.provider || ''} ${tx.bankName || ''}`.toLowerCase();
    return WALLET_KW.some((k) => hay.includes(k)) ? 'wallet' : 'bank';
  }

  normalizeAgentRecord(agent, banks = []) {
    const bankList = banks.length > 0 ? banks : (this.bankService?.banks || []);
    const baseName = agent.recipientName || agent.name;
    const bankText = String(agent.bankName || '').toLowerCase();
    const existingAccounts =
      agent.paymentAccounts && typeof agent.paymentAccounts === 'object'
        ? { ...agent.paymentAccounts }
        : {};

    const cleanAccounts = {};

    // Sanitize existing paymentAccounts keys
    Object.entries(existingAccounts).forEach(([channelId, entry]) => {
      if (!entry || typeof entry !== 'object') return;
      const matchedBank = bankList.find((b) => b.id === channelId);
      const railType =
        entry.railType === 'wallet' || entry.railType === 'bank'
          ? entry.railType
          : matchedBank
          ? matchedBank.railType
          : WALLET_KW.some((k) => channelId.toLowerCase().includes(k))
          ? 'wallet'
          : 'bank';

      const acct = String(entry.accountNumber || '').trim();
      const validFormat =
        railType === 'wallet' ? this.isMobilePhoneFormat(acct) : this.isBankAccountFormat(acct);

      cleanAccounts[channelId] = {
        channelId,
        railType,
        channelName: entry.channelName || matchedBank?.name || channelId,
        enabled: Boolean(entry.enabled && acct && validFormat),
        accountNumber: validFormat ? acct : '',
        recipientName: entry.recipientName || baseName,
      };
    });

    // Migrate legacy agent phone / single bankName / banks.json assignments cleanly (never crossing wallet phones into banks)
    const phone = String(agent.phone || '').trim();
    const legacyAcc = String(agent.accountNumber || '').trim();

    if (bankList.length > 0) {
      bankList.forEach((b) => {
        if (cleanAccounts[b.id]?.accountNumber) return;

        const isAssignedAgent =
          (agent.telegramUsername &&
            b.agentTelegram?.toLowerCase() === agent.telegramUsername.toLowerCase()) ||
          (agent.telegramUsername &&
            b.withdrawalAgentTelegram?.toLowerCase() === agent.telegramUsername.toLowerCase()) ||
          b.agentId === agent.id;

        if (b.railType === 'wallet') {
          const mentionsWallet =
            b.id === 'telebirr_fast' ||
            (b.logoType === 'cbe_birr' && bankText.includes('birr')) ||
            (b.logoType === 'ebirr' && bankText.includes('ebirr')) ||
            bankText.includes(String(b.name || '').toLowerCase());

          if (isAssignedAgent && this.isMobilePhoneFormat(b.accountNumber)) {
            cleanAccounts[b.id] = {
              channelId: b.id,
              railType: 'wallet',
              channelName: b.name,
              enabled: true,
              accountNumber: this.isMobilePhoneFormat(phone) ? phone : b.accountNumber,
              recipientName: baseName,
            };
          } else if (mentionsWallet && this.isMobilePhoneFormat(phone)) {
            cleanAccounts[b.id] = {
              channelId: b.id,
              railType: 'wallet',
              channelName: b.name,
              enabled: true,
              accountNumber: phone,
              recipientName: baseName,
            };
          }
        } else {
          // Commercial Bank rail: strictly require real non-phone bank account!
          const mentionsThisBank =
            (b.id === 'cbe_bank' && /\bcbe\b|commercial bank/i.test(bankText) && !/cbe\s*birr/i.test(bankText.replace(/telebirr\s*&\s*cbe/i, 'cbe'))) ||
            (b.id === 'awash_bank' && bankText.includes('awash')) ||
            (b.id === 'bank_of_abyssinia' && /abyssinia|boa/i.test(bankText)) ||
            (b.id === 'coop_bank' && bankText.includes('coop'));

          if (isAssignedAgent && this.isBankAccountFormat(b.accountNumber)) {
            cleanAccounts[b.id] = {
              channelId: b.id,
              railType: 'bank',
              channelName: b.name,
              enabled: true,
              accountNumber: b.accountNumber,
              recipientName: b.recipientName || baseName,
            };
          } else if (mentionsThisBank && this.isBankAccountFormat(legacyAcc)) {
            cleanAccounts[b.id] = {
              channelId: b.id,
              railType: 'bank',
              channelName: b.name,
              enabled: true,
              accountNumber: legacyAcc,
              recipientName: baseName,
            };
          }
        }
      });
    } else if (!cleanAccounts.telebirr_fast && this.isMobilePhoneFormat(phone)) {
      cleanAccounts.telebirr_fast = {
        channelId: 'telebirr_fast',
        railType: 'wallet',
        channelName: 'Telebirr',
        enabled: true,
        accountNumber: phone,
        recipientName: baseName,
      };
    }

    return {
      ...agent,
      paymentAccounts: cleanAccounts,
      totalDepositsHandled: Number(agent.totalDepositsHandled) || 0,
      totalDepositsCount: Number(agent.totalDepositsCount) || 0,
      totalWithdrawalsHandled: Number(agent.totalWithdrawalsHandled) || 0,
      totalWithdrawalsCount: Number(agent.totalWithdrawalsCount) || 0,
      totalWithdrawalFees: Number(agent.totalWithdrawalFees) || 0,
      totalCommissionEarned: Number(agent.totalCommissionEarned) || 0,
    };
  }

  getAgentAccountForChannel(agent, bank) {
    if (!agent || !bank) return null;
    const railType = bank.railType || 'bank';
    const entry = agent.paymentAccounts?.[bank.id];
    if (entry && entry.enabled !== false && entry.accountNumber) {
      const validFormat =
        railType === 'wallet'
          ? this.isMobilePhoneFormat(entry.accountNumber)
          : this.isBankAccountFormat(entry.accountNumber);
      if (validFormat) {
        return {
          channelId: bank.id,
          railType,
          channelName: bank.name,
          accountNumber: entry.accountNumber,
          recipientName: entry.recipientName || agent.recipientName || agent.name,
          enabled: true,
        };
      }
    }
    return null;
  }

  // Authoritative router: resolves active, available agent & exact account for selected Bank or Wallet
  resolveAgentForChannel(bank, { agentId = null } = {}) {
    if (!bank) return { success: false, error: 'Invalid payment method' };
    const railType = bank.railType || 'bank';
    const railLabel = railType === 'wallet' ? 'Mobile Wallet' : 'Bank';

    if (agentId) {
      const agent = this.agents.find((a) => a.id === agentId);
      if (!agent) {
        return { success: false, error: 'የተመረጠው ወኪል አልተገኘም (Selected agent not found)' };
      }
      if (agent.status !== 'active') {
        return { success: false, error: 'ይህ ወኪል በአሁኑ ሰዓት አይሰራም (Selected agent account is inactive)' };
      }
      if (agent.isAvailable === false) {
        return {
          success: false,
          error: `ይቅርታ፣ ወኪል "${agent.name}" በአሁኑ ሰዓት ክፍት አይደለም (Offline)። እባክዎ ክፍት የሆነ ሌላ ወኪል ይምረጡ።`,
        };
      }
      const channelAcc = this.getAgentAccountForChannel(agent, bank);
      if (!channelAcc) {
        return {
          success: false,
          error: `ወኪል "${agent.name}" ለዚህ ${railLabel} (${bank.name}) የሂሳብ ቁጥር አላዘጋጀም (Selected agent does not support ${bank.name}).`,
        };
      }
      return { success: true, agent, channelAccount: channelAcc };
    }

    // Automatic selection among online active agents that explicitly support this Bank/Wallet
    const preferredTelegram = (bank.withdrawalAgentTelegram || bank.agentTelegram || '').toLowerCase();
    const candidates = this.agents.filter(
      (a) =>
        a.status === 'active' &&
        a.isAvailable !== false &&
        this.getAgentAccountForChannel(a, bank) !== null
    );

    const agent =
      candidates.find((a) => a.telegramUsername?.toLowerCase() === preferredTelegram) ||
      candidates[0];

    if (!agent) {
      return {
        success: false,
        error: `ይቅርታ፣ ለ${bank.name} (${railLabel}) በአሁኑ ሰዓት ክፍት ወኪል የለም (No online cashier supports ${bank.name} right now).`,
      };
    }

    const channelAcc = this.getAgentAccountForChannel(agent, bank);
    return { success: true, agent, channelAccount: channelAcc };
  }

  saveTransactions() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      fs.writeFileSync(this.txFile, JSON.stringify(this.transactions, null, 2), 'utf8');
    } catch (e) {
      console.error('Failed to save transactions to disk:', e);
    }
  }

  saveAgents() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      fs.writeFileSync(this.agentsFile, JSON.stringify(this.agents, null, 2), 'utf8');
    } catch (e) {
      console.error('Failed to save agents to disk:', e);
    }
  }

  saveVerifiedReceipts() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      fs.writeFileSync(this.receiptsFile, JSON.stringify(this.verifiedReceipts, null, 2), 'utf8');
    } catch (e) {
      console.error('Failed to save verified receipts to disk:', e);
    }
  }

  normalizeReference(code) {
    if (!code) return '';
    return String(code).trim().toUpperCase().replace(/[\s_-]+/g, '');
  }

  // Anti-fraud: Validate if a reference code has already been used without exposing sensitive details
  validateReference(referenceCode, userId = null) {
    if (!referenceCode) {
      return { valid: true };
    }
    const clean = this.normalizeReference(referenceCode);
    if (!clean || (clean.startsWith('REF') && clean.length <= 11)) {
      return { valid: true };
    }

    // 1. Check all past and pending transactions in database
    const existingTx = this.transactions.find((t) => {
      const txRef = this.normalizeReference(t.referenceCode || t.receiptRef);
      return txRef && txRef === clean;
    });

    if (existingTx) {
      return {
        valid: false,
        error: 'ይህ የትራንዛክሽን መለያ ቁጥር ተቀባይነት የለውም፤ እባክዎ ትክክለኛ የከፈሉበትን ደረሰኝ መለያ ያስገቡ (Invalid transaction reference. Please verify your payment receipt and try again).',
      };
    }

    // 2. Check all matched verified receipts
    const matchedReceipt = this.verifiedReceipts.find((r) => {
      const rcptRef = this.normalizeReference(r.referenceCode);
      return rcptRef && rcptRef === clean && r.matched === true;
    });

    if (matchedReceipt) {
      return {
        valid: false,
        error: 'ይህ የትራንዛክሽን መለያ ቁጥር ተቀባይነት የለውም፤ እባክዎ ትክክለኛ የከፈሉበትን ደረሰኝ መለያ ያስገቡ (Invalid transaction reference. Please verify your payment receipt and try again).',
      };
    }

    return {
      valid: true,
      cleanReference: clean,
    };
  }

  // Anti-fraud: Check if this transaction reference number was already recorded in any transaction
  isReferenceUsed(referenceCode, userId = null) {
    const val = this.validateReference(referenceCode, userId);
    return !val.valid;
  }

  // Ingest incoming SMS from Agent phone (Telebirr / CBE) & Auto-match pending deposit
  recordIncomingSms(smsText, agentId = null) {
    const parsed = parseEthiopianSms(smsText);
    if (!parsed.referenceCode) {
      return { success: false, error: 'Could not extract valid transaction reference from SMS message' };
    }

    const cleanRef = parsed.referenceCode.toUpperCase();

    // Check if receipt is already recorded in verifiedReceipts
    let receipt = this.verifiedReceipts.find((r) => r.referenceCode === cleanRef);
    if (!receipt) {
      receipt = {
        id: 'rcpt_' + Date.now(),
        referenceCode: cleanRef,
        amount: parsed.amount,
        senderPhone: parsed.senderPhone,
        provider: parsed.provider,
        agentId: agentId || null,
        rawText: smsText,
        createdAt: new Date().toISOString(),
        matched: false,
        depositId: null,
      };
      this.verifiedReceipts.unshift(receipt);
      this.saveVerifiedReceipts();
    }

    // Look for an existing pending deposit waiting for this referenceCode
    const pendingTx = this.transactions.find(
      (t) =>
        t.type === 'deposit' &&
        t.status === 'pending' &&
        t.referenceCode &&
        t.referenceCode.trim().toUpperCase() === cleanRef
    );

    if (pendingTx) {
      // Find agent handling this
      const targetAgentId = agentId || pendingTx.agentId || (this.agents[0] ? this.agents[0].id : null);
      if (targetAgentId) {
        const approval = this.agentVerifyDeposit(targetAgentId, pendingTx.id);
        if (approval.success) {
          pendingTx.processedBy = 'Auto-Verified via Telebirr SMS';
          receipt.matched = true;
          receipt.depositId = pendingTx.id;
          this.saveVerifiedReceipts();
          this.saveTransactions();
          return {
            success: true,
            autoApproved: true,
            message: `✅ Matched and Auto-Approved ${pendingTx.amount} ETB deposit for ${pendingTx.username}!`,
            transaction: pendingTx,
            receipt,
            userId: pendingTx.userId,
            playerMainWallet: approval.playerMainWallet,
          };
        }
      }
    }

    return {
      success: true,
      autoApproved: false,
      message: `Verified SMS logged for Ref #${cleanRef} (${parsed.amount ? parsed.amount + ' ETB' : 'amount detected'}). Ready for instant player deposit match!`,
      receipt,
    };
  }

  // Consume a verified receipt when a player submits a deposit request
  consumeVerifiedReceipt(referenceCode, amount) {
    if (!referenceCode) return null;
    const cleanRef = referenceCode.trim().toUpperCase();
    const receipt = this.verifiedReceipts.find(
      (r) =>
        !r.matched &&
        r.referenceCode === cleanRef &&
        (!amount || !r.amount || Math.abs(r.amount - amount) <= 1)
    );
    if (receipt) {
      receipt.matched = true;
      this.saveVerifiedReceipts();
      return receipt;
    }
    return null;
  }

  addTransaction(tx) {
    this.transactions.unshift(tx);
    this.saveTransactions();
    return tx;
  }

  // Verify Admin Auth
  verifyAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    const token = authHeader ? authHeader.replace('Bearer ', '') : req.query.token;
    if (token === this.adminToken) {
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized: Invalid Admin Credentials' });
  }

  login(pin) {
    if (pin === this.adminPin) {
      return { success: true, token: this.adminToken };
    }
    return { success: false, error: 'Incorrect Admin PIN / Password' };
  }

  // Financial Asset Breakdown for Bingo Company (distinguishing Mobile Wallets vs Commercial Banks)
  getCompanyAssetMetrics() {
    const approvedDepositTxs = this.transactions.filter(
      (t) => t.type === 'deposit' && (t.status === 'approved' || t.status === 'completed')
    );
    const approvedDeposits = approvedDepositTxs.reduce(
      (sum, t) => sum + (Number(t.amount) || 0),
      0
    );

    const walletDeposits = approvedDepositTxs
      .filter((t) => this.inferTxRailType(t) === 'wallet')
      .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
    const bankDeposits = approvedDepositTxs
      .filter((t) => this.inferTxRailType(t) === 'bank')
      .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

    const approvedWithdrawals = this.transactions.filter(
      (t) => t.type === 'withdrawal' && (t.status === 'approved' || t.status === 'completed')
    );
    const totalApprovedWithdrawalGross = approvedWithdrawals.reduce(
      (sum, t) => sum + (Number(t.amount) || 0),
      0
    );
    const getPaidVal = (t) =>
      t.actualPaidAmount !== undefined
        ? Number(t.actualPaidAmount)
        : t.netPayout !== undefined
        ? Number(t.netPayout)
        : Number(t.amount) - (Number(t.cutAmount) || 0);

    const totalWithdrawalsNetPaid = approvedWithdrawals.reduce(
      (sum, t) => sum + getPaidVal(t),
      0
    );
    const walletWithdrawalsPaid = approvedWithdrawals
      .filter((t) => this.inferTxRailType(t) === 'wallet')
      .reduce((sum, t) => sum + getPaidVal(t), 0);
    const bankWithdrawalsPaid = approvedWithdrawals
      .filter((t) => this.inferTxRailType(t) === 'bank')
      .reduce((sum, t) => sum + getPaidVal(t), 0);

    const totalTransactionFees = approvedWithdrawals.reduce(
      (sum, t) => sum + (Number(t.transactionFee) || 0),
      0
    );
    const totalWithdrawalCuts = approvedWithdrawals.reduce(
      (sum, t) =>
        sum +
        (t.cutAmount !== undefined
          ? Number(t.cutAmount)
          : Math.round(
              Number(t.amount) *
                ((t.cutPercent !== undefined ? t.cutPercent : this.withdrawalCutPercent) / 100)
            )),
      0
    );

    const pendingWithdrawals = this.transactions.filter(
      (t) => t.type === 'withdrawal' && t.status === 'pending'
    );
    const pendingWithdrawalGross = pendingWithdrawals.reduce(
      (sum, t) => sum + (Number(t.amount) || 0),
      0
    );
    const pendingWithdrawalNetPayable = pendingWithdrawals.reduce(
      (sum, t) =>
        sum +
        (t.netPayout !== undefined
          ? Number(t.netPayout)
          : Number(t.amount) - (Number(t.cutAmount) || 0)),
      0
    );

    const houseCutRate = this.gameEngine.houseCut;
    const totalGameHouseProfit = Math.floor(
      this.gameEngine.history.reduce(
        (sum, h) => sum + (h.bet * h.playersCount * houseCutRate),
        0
      ) +
        (this.gameEngine.takenCartelas.size * this.gameEngine.stake * houseCutRate)
    );

    const totalCompanyProfit = totalGameHouseProfit + totalWithdrawalCuts;
    // Current Remaining Money Asset for the Bingo Company
    const companyMoneyAsset = Math.max(
      0,
      approvedDeposits + totalCompanyProfit - totalWithdrawalsNetPaid
    );

    return {
      approvedDeposits,
      walletDeposits,
      bankDeposits,
      totalApprovedWithdrawalGross,
      totalWithdrawalsNetPaid, // Successful payouts sent
      walletWithdrawalsPaid,
      bankWithdrawalsPaid,
      totalWithdrawalCuts, // Company cuts earned from cashouts
      totalGameHouseProfit, // Game house rake profit
      totalCompanyProfit, // Total company revenue
      pendingWithdrawalsCount: pendingWithdrawals.length,
      pendingWithdrawalGross,
      pendingWithdrawalNetPayable,
      totalTransactionFees, // Total optional bank transfer costs recorded
      companyMoneyAsset, // How many left money asset for the bingo company!
      withdrawalCutPercent: this.withdrawalCutPercent,
    };
  }

  // Dashboard High-Level Metrics
  getDashboardStats() {
    const totalTransactions = this.transactions.length;
    const pendingTransactions = this.transactions.filter((t) => t.status === 'pending');
    const assetMetrics = this.getCompanyAssetMetrics();

    const activePlayersCount = this.gameEngine.users.size;
    const currentRoundPlayers = this.gameEngine.takenCartelas.size;
    const currentDerash = this.gameEngine.getDerash();
    const houseCutRate = this.gameEngine.houseCut;

    return {
      totalPlayers: activePlayersCount,
      currentRoundPlayers,
      currentDerash,
      stake: this.gameEngine.stake,
      houseCutRate: Math.round(houseCutRate * 100),
      gameState: this.gameEngine.state,
      gameId: this.gameEngine.gameId,
      enableSimulation: this.gameEngine.enableSimulation,
      estimatedHouseProfit: assetMetrics.totalGameHouseProfit,
      totalApprovedDeposits: assetMetrics.approvedDeposits,
      pendingWithdrawalsCount: assetMetrics.pendingWithdrawalsCount,
      pendingWithdrawalAmount: assetMetrics.pendingWithdrawalNetPayable,
      companyAssets: assetMetrics,
      totalAgents: this.agents.length,
      activeAgents: this.agents.filter((a) => a.status === 'active').length,
    };
  }

  // --- Payment Management ---
  getPayments(filter = {}) {
    let list = [...this.transactions];
    if (filter.status && filter.status !== 'all') {
      list = list.filter((t) => t.status === filter.status);
    }
    if (filter.type && filter.type !== 'all') {
      list = list.filter((t) => t.type === filter.type);
    }
    if (filter.railType && filter.railType !== 'all') {
      list = list.filter((t) => this.inferTxRailType(t) === filter.railType);
    }
    if (filter.agentId) {
      list = list.filter((t) => t.agentId === filter.agentId);
    }
    return list.map((t) => ({
      ...t,
      railType: this.inferTxRailType(t),
    }));
  }

  deletePayment(txId) {
    const index = this.transactions.findIndex((tx) => tx.id === txId);
    if (index < 0) return { success: false, error: 'Payment not found' };
    if (this.transactions[index].status === 'approved') {
      return { success: false, error: 'Approved payments are locked to preserve wallet and audit history.' };
    }
    this.transactions.splice(index, 1);
    this.saveTransactions();
    return { success: true };
  }

  deleteAgent(agentId) {
    const index = this.agents.findIndex((agent) => agent.id === agentId);
    if (index < 0) return { success: false, error: 'Agent not found' };
    const pending = this.transactions.some((tx) => tx.agentId === agentId && tx.status === 'pending');
    if (pending) return { success: false, error: 'This agent has pending payments. Resolve them before deleting the agent.' };
    this.agents.splice(index, 1);
    this.saveAgents();
    return { success: true };
  }

  removePaymentMethodFromAgents(methodId) {
    let changed = false;
    this.agents.forEach((agent) => {
      if (agent.paymentAccounts && Object.prototype.hasOwnProperty.call(agent.paymentAccounts, methodId)) {
        delete agent.paymentAccounts[methodId];
        changed = true;
      }
    });
    if (changed) this.saveAgents();
    return { success: true };
  }

  approvePayment(txId, processedBy = 'Admin') {
    const tx = this.transactions.find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Transaction not found' };
    if (tx.status !== 'pending') return { success: false, error: 'Transaction is not pending' };

    tx.railType = this.inferTxRailType(tx);
    tx.status = 'approved';
    tx.processedAt = new Date().toLocaleTimeString();
    tx.processedBy = processedBy;

    // If it was a deposit, credit user's main cash wallet cleanly and persist
    if (tx.type === 'deposit') {
      let user = this.gameEngine.users.get(String(tx.userId));
      if (!user) {
        user = {
          id: String(tx.userId),
          username: tx.username || 'Player_' + tx.userId,
          firstName: tx.username || 'Player',
          mainWallet: 0,
          playWallet: 0,
          lockedBonus: 0,
          createdAt: new Date().toISOString(),
        };
        this.gameEngine.users.set(String(tx.userId), user);
      }
      user.mainWallet = (Number(user.mainWallet) || 0) + (Number(tx.amount) || 0);
      this.gameEngine.saveUsers();

      // Track deposit against assigned agent if present (and update float if sufficient)
      if (tx.agentId) {
        const agent = this.agents.find((a) => a.id === tx.agentId);
        if (agent) {
          agent.totalDepositsHandled = (Number(agent.totalDepositsHandled) || 0) + (Number(tx.amount) || 0);
          agent.totalDepositsCount = (Number(agent.totalDepositsCount) || 0) + 1;
          if (agent.balance >= tx.amount) {
            agent.balance -= tx.amount;
            const commission = Math.round(tx.amount * (agent.commissionRate / 100));
            agent.totalCommissionEarned = (Number(agent.totalCommissionEarned) || 0) + commission;
          }
          this.saveAgents();
        }
      }
    }

    this.saveTransactions();
    return { success: true, transaction: tx };
  }

  rejectPayment(txId, reason = 'Verification failed', processedBy = 'Admin') {
    const tx = this.transactions.find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Transaction not found' };
    if (tx.status !== 'pending') return { success: false, error: 'Transaction is not pending' };

    tx.railType = this.inferTxRailType(tx);
    tx.status = 'rejected';
    tx.rejectionReason = reason;
    tx.processedAt = new Date().toLocaleTimeString();
    tx.processedBy = processedBy;

    // If it was a withdrawal, refund back to user's main wallet cleanly and save
    if (tx.type === 'withdrawal') {
      const user = this.gameEngine.users.get(String(tx.userId));
      if (user) {
        user.mainWallet = (Number(user.mainWallet) || 0) + (Number(tx.amount) || 0);
        this.gameEngine.saveUsers();
      }
    }

    this.saveTransactions();
    return { success: true, transaction: tx };
  }

  manualBalanceAdjust(userId, amount, walletType = 'mainWallet', note = '') {
    const user = this.gameEngine.users.get(userId);
    if (!user) return { success: false, error: 'Player not found' };

    const num = parseInt(amount);
    if (isNaN(num)) return { success: false, error: 'Invalid amount' };

    if (walletType === 'mainWallet') {
      user.mainWallet = Math.max(0, user.mainWallet + num);
    } else {
      user.playWallet = Math.max(0, user.playWallet + num);
    }
    this.gameEngine.saveUsers();

    // Record adjustment transaction
    this.addTransaction({
      id: 'tx_adj_' + Date.now(),
      userId: user.id,
      username: user.username,
      type: num >= 0 ? 'deposit' : 'withdrawal',
      amount: Math.abs(num),
      railType: 'wallet',
      provider: walletType === 'mainWallet' ? 'Main Wallet Adjust' : 'Play Wallet Adjust',
      accountNumber: 'SYSTEM',
      referenceCode: `ADJ-${note || 'Manual'}`,
      status: 'approved',
      createdAt: new Date().toLocaleTimeString(),
      processedAt: new Date().toLocaleTimeString(),
    });

    return { success: true, user };
  }

  // --- Players Management ---
  getPlayers(search = '') {
    const list = Array.from(this.gameEngine.users.values()).map((u) => ({
      ...u,
      status: u.status || 'active',
      isOnline: true,
    }));

    if (!search) return list;
    const q = search.toLowerCase();
    return list.filter(
      (u) =>
        u.id.toLowerCase().includes(q) ||
        (u.username && u.username.toLowerCase().includes(q)) ||
        (u.firstName && u.firstName.toLowerCase().includes(q))
    );
  }

  updatePlayerStatus(userId, status) {
    const user = this.gameEngine.users.get(userId);
    if (!user) return { success: false, error: 'Player not found' };
    user.status = status; // 'active' | 'suspended' | 'banned'
    this.gameEngine.saveUsers();
    return { success: true, user };
  }

  // Helper: compute complete tracking stats separated cleanly by Mobile Wallets vs Commercial Banks
  computeAgentTrackingStats(agent) {
    const agentTxs = this.transactions.filter(
      (t) =>
        t.agentId === agent.id ||
        (agent.telegramUsername && t.agentTelegram?.toLowerCase() === agent.telegramUsername.toLowerCase())
    );

    const deposits = agentTxs.filter((t) => t.type === 'deposit');
    const withdrawals = agentTxs.filter((t) => t.type === 'withdrawal');

    const approvedDeposits = deposits.filter((t) => t.status === 'approved' || t.status === 'completed');
    const approvedWithdrawals = withdrawals.filter((t) => t.status === 'approved' || t.status === 'completed');

    const walletApprovedDep = approvedDeposits.filter((t) => this.inferTxRailType(t) === 'wallet');
    const bankApprovedDep = approvedDeposits.filter((t) => this.inferTxRailType(t) === 'bank');
    const walletApprovedWith = approvedWithdrawals.filter((t) => this.inferTxRailType(t) === 'wallet');
    const bankApprovedWith = approvedWithdrawals.filter((t) => this.inferTxRailType(t) === 'bank');

    const paidVal = (t) => Number(t.actualPaidAmount) || Number(t.netPayout) || Number(t.amount) || 0;

    const txDepositSum = approvedDeposits.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const txWithdrawalSum = approvedWithdrawals.reduce((acc, t) => acc + paidVal(t), 0);

    const walletDepositsAmount = walletApprovedDep.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const bankDepositsAmount = bankApprovedDep.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
    const walletWithdrawalsAmount = walletApprovedWith.reduce((acc, t) => acc + paidVal(t), 0);
    const bankWithdrawalsAmount = bankApprovedWith.reduce((acc, t) => acc + paidVal(t), 0);

    // Per-channel (Telebirr vs CBE Bank vs Awash Bank...) breakdown
    const channelMap = {};
    [...approvedDeposits, ...approvedWithdrawals].forEach((t) => {
      const chKey = t.bankId || t.provider || 'other';
      const railType = this.inferTxRailType(t);
      if (!channelMap[chKey]) {
        channelMap[chKey] = {
          channelId: chKey,
          channelName: t.bankName || t.provider || chKey,
          railType,
          depositsAmount: 0,
          depositsCount: 0,
          withdrawalsAmount: 0,
          withdrawalsCount: 0,
        };
      }
      if (t.type === 'deposit') {
        channelMap[chKey].depositsAmount += Number(t.amount) || 0;
        channelMap[chKey].depositsCount += 1;
      } else {
        channelMap[chKey].withdrawalsAmount += paidVal(t);
        channelMap[chKey].withdrawalsCount += 1;
      }
    });

    return {
      agentTxs,
      deposits,
      withdrawals,
      stats: {
        totalDepositsAmount: Math.max(Number(agent.totalDepositsHandled) || 0, txDepositSum),
        totalDepositsCount: Math.max(Number(agent.totalDepositsCount) || 0, approvedDeposits.length),
        pendingDepositsCount: deposits.filter((t) => t.status === 'pending').length,
        walletDepositsAmount,
        walletDepositsCount: walletApprovedDep.length,
        bankDepositsAmount,
        bankDepositsCount: bankApprovedDep.length,

        totalWithdrawalsAmount: Math.max(Number(agent.totalWithdrawalsHandled) || 0, txWithdrawalSum),
        totalWithdrawalsCount: Math.max(Number(agent.totalWithdrawalsCount) || 0, approvedWithdrawals.length),
        pendingWithdrawalsCount: withdrawals.filter((t) => t.status === 'pending').length,
        walletWithdrawalsAmount,
        walletWithdrawalsCount: walletApprovedWith.length,
        bankWithdrawalsAmount,
        bankWithdrawalsCount: bankApprovedWith.length,

        totalWithdrawalFees: Number(agent.totalWithdrawalFees) || 0,
        totalCommissionEarned: Number(agent.totalCommissionEarned) || 0,
        currentFloat: agent.balance,
        channelBreakdown: Object.values(channelMap),
      },
    };
  }

  // --- Agents Management (Admin Side) ---
  getAgents() {
    return this.agents.map((ag) => {
      const { stats } = this.computeAgentTrackingStats(ag);
      return {
        ...ag,
        totalDepositsHandled: stats.totalDepositsAmount,
        totalDepositsCount: stats.totalDepositsCount,
        pendingDepositsCount: stats.pendingDepositsCount,
        walletDepositsHandled: stats.walletDepositsAmount,
        walletDepositsCount: stats.walletDepositsCount,
        bankDepositsHandled: stats.bankDepositsAmount,
        bankDepositsCount: stats.bankDepositsCount,
        totalWithdrawalsHandled: stats.totalWithdrawalsAmount,
        totalWithdrawalsCount: stats.totalWithdrawalsCount,
        pendingWithdrawalsCount: stats.pendingWithdrawalsCount,
        walletWithdrawalsHandled: stats.walletWithdrawalsAmount,
        walletWithdrawalsCount: stats.walletWithdrawalsCount,
        bankWithdrawalsHandled: stats.bankWithdrawalsAmount,
        bankWithdrawalsCount: stats.bankWithdrawalsCount,
        totalWithdrawalFees: stats.totalWithdrawalFees,
        channelBreakdown: stats.channelBreakdown,
      };
    });
  }

  // Get detailed ledger and tracking history for a specific agent (separated by Bank vs Wallet)
  getAgentLedger(agentId) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const { agentTxs, deposits, withdrawals, stats } = this.computeAgentTrackingStats(agent);

    return {
      success: true,
      agent: {
        id: agent.id,
        name: agent.name,
        phone: agent.phone,
        bankName: agent.bankName,
        accountNumber: agent.accountNumber,
        paymentAccounts: agent.paymentAccounts || {},
        recipientName: agent.recipientName || agent.name,
        telegramUsername: agent.telegramUsername,
        balance: agent.balance,
        commissionRate: agent.commissionRate,
        isAvailable: agent.isAvailable !== false,
      },
      stats,
      transactions: agentTxs.map((t) => ({ ...t, railType: this.inferTxRailType(t) })),
      deposits: deposits.map((t) => ({ ...t, railType: this.inferTxRailType(t) })),
      withdrawals: withdrawals.map((t) => ({ ...t, railType: this.inferTxRailType(t) })),
    };
  }

  getActiveAgents() {
    return this.agents.filter((a) => a.status === 'active' && a.isAvailable !== false);
  }

  getPublicAgents(bankId = null) {
    return this.agents
      .filter((a) => {
        if (a.status !== 'active' || a.isAvailable === false) return false;
        if (bankId) {
          const acc = a.paymentAccounts?.[bankId];
          return Boolean(acc && acc.enabled !== false && acc.accountNumber);
        }
        return true;
      })
      .map((a) => ({
        id: a.id,
        name: a.name,
        phone: a.phone,
        bankName: a.bankName,
        recipientName: a.recipientName || a.name,
        telegramUsername: a.telegramUsername,
        commissionRate: a.commissionRate,
        isAvailable: true,
        availableNote: a.availableNote || 'ክፍት ነው (Available)',
        paymentAccounts: a.paymentAccounts || {},
      }));
  }

  createAgent(agentData) {
    const activeDepositBanks = (this.bankService?.banks || []).filter(
      (bank) => bank.enabled !== false && bank.allowDeposit !== false
    );
    const suppliedAccounts = agentData.paymentAccounts && typeof agentData.paymentAccounts === 'object'
      ? agentData.paymentAccounts
      : {};
    for (const bank of activeDepositBanks) {
      const account = suppliedAccounts[bank.id];
      if (!account?.accountNumber || !String(account.recipientName || '').trim()) {
        return { success: false, error: `Add an account number and account holder for ${bank.name}.` };
      }
      const validation = this.bankService?.validateAccountForRail(
        bank.railType || 'bank', account.accountNumber, bank.name
      );
      if (validation && !validation.valid) return { success: false, error: validation.error };
    }
    const draft = {
      id: 'agent_' + (Date.now().toString().slice(-4)),
      name: agentData.name,
      phone: agentData.phone,
      bankName: agentData.bankName || 'Telebirr & CBE',
      accountNumber: agentData.accountNumber || '',
      recipientName: agentData.recipientName || agentData.name,
      telegramUsername: (agentData.telegramUsername || '').replace('@', ''),
      pin: agentData.pin || '1234',
      commissionRate: parseFloat(agentData.commissionRate) || 7,
      balance: parseInt(agentData.initialFloat) || 1000,
      paymentAccounts: suppliedAccounts,
      totalPlayersOnboarded: 0,
      totalDepositsHandled: 0,
      totalDepositsCount: 0,
      totalWithdrawalsHandled: 0,
      totalWithdrawalsCount: 0,
      totalWithdrawalFees: 0,
      totalCommissionEarned: 0,
      status: 'active',
      isAvailable: agentData.isAvailable !== undefined ? !!agentData.isAvailable : true,
      availableNote: agentData.availableNote || 'ክፍት ነው (Instant deposit)',
      createdAt: new Date().toISOString().split('T')[0],
    };
    const newAgent = this.normalizeAgentRecord(draft, this.bankService?.banks || []);
    this.agents.unshift(newAgent);
    this.saveAgents();
    return { success: true, agent: newAgent };
  }

  updateAgent(agentId, data) {
    const idx = this.agents.findIndex((a) => a.id === agentId);
    if (idx === -1) return { success: false, error: 'Agent not found' };
    const agent = this.agents[idx];

    if (data.name) agent.name = data.name;
    if (data.phone) agent.phone = data.phone;
    if (data.bankName) agent.bankName = data.bankName;
    if (data.accountNumber !== undefined) agent.accountNumber = data.accountNumber;
    if (data.recipientName) agent.recipientName = data.recipientName;
    if (data.telegramUsername !== undefined) agent.telegramUsername = data.telegramUsername.replace('@', '');
    if (data.pin) agent.pin = data.pin;
    if (data.commissionRate) agent.commissionRate = parseFloat(data.commissionRate);
    if (data.isAvailable !== undefined) agent.isAvailable = !!data.isAvailable;
    if (data.availableNote !== undefined) agent.availableNote = data.availableNote;

    if (data.paymentAccounts && typeof data.paymentAccounts === 'object') {
      // Validate format separation (Mobile Wallets vs Commercial Banks) before saving
      const bankList = this.bankService?.banks || [];
      for (const [channelId, acc] of Object.entries(data.paymentAccounts)) {
        if (!acc || !acc.enabled || !acc.accountNumber) continue;
        const matchedBank = bankList.find((b) => b.id === channelId);
        const railType = acc.railType || matchedBank?.railType || 'bank';
        if (this.bankService) {
          const check = this.bankService.validateAccountForRail(
            railType,
            acc.accountNumber,
            matchedBank?.name || channelId
          );
          if (!check.valid) {
            return { success: false, error: check.error };
          }
        }
      }
      agent.paymentAccounts = data.paymentAccounts;
    }

    this.agents[idx] = this.normalizeAgentRecord(agent, this.bankService?.banks || []);
    this.saveAgents();
    return { success: true, agent: this.agents[idx] };
  }

  creditAgentFloat(agentId, amount) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };
    const num = parseInt(amount);
    if (isNaN(num) || num <= 0) return { success: false, error: 'Invalid amount' };
    agent.balance += num;
    this.saveAgents();
    return { success: true, agent };
  }

  toggleAgentStatus(agentId) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };
    agent.status = agent.status === 'active' ? 'inactive' : 'active';
    this.saveAgents();
    return { success: true, agent };
  }

  toggleAgentAvailability(agentId, isAvailable, note) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    if (typeof isAvailable === 'boolean') {
      agent.isAvailable = isAvailable;
    } else {
      agent.isAvailable = agent.isAvailable === false ? true : false;
    }

    if (note !== undefined && note !== null) {
      agent.availableNote = note;
    } else if (!agent.availableNote) {
      agent.availableNote = agent.isAvailable ? 'ክፍት ነው (Available)' : 'ተዘግቷል (Offline)';
    }

    this.saveAgents();
    return { success: true, agent };
  }

  // --- AGENT PORTAL METHODS (Agent checking & crediting deposits) ---

  agentLogin(phone, pin) {
    const agent = this.agents.find((a) => a.phone === phone.trim());
    if (!agent) return { success: false, error: 'Agent phone number not registered' };
    if (agent.pin !== pin.trim()) return { success: false, error: 'Invalid Agent PIN' };
    if (agent.status !== 'active') return { success: false, error: 'Agent account is inactive or disabled' };

    const { stats } = this.computeAgentTrackingStats(agent);
    const agentToken = `agent_token_${agent.id}_${Date.now()}`;
    return {
      success: true,
      token: agentToken,
      agent: {
        id: agent.id,
        name: agent.name,
        phone: agent.phone,
        bankName: agent.bankName,
        accountNumber: agent.accountNumber,
        paymentAccounts: agent.paymentAccounts || {},
        recipientName: agent.recipientName || agent.name,
        telegramUsername: agent.telegramUsername,
        commissionRate: agent.commissionRate,
        balance: agent.balance,
        isAvailable: agent.isAvailable !== false,
        availableNote: agent.availableNote || (agent.isAvailable !== false ? 'ክፍት ነው (Available)' : 'ተዘግቷል (Offline)'),
        totalDepositsHandled: stats.totalDepositsAmount,
        totalDepositsCount: stats.totalDepositsCount,
        totalWithdrawalsHandled: stats.totalWithdrawalsAmount,
        totalWithdrawalsCount: stats.totalWithdrawalsCount,
        totalCommissionEarned: stats.totalCommissionEarned,
      },
    };
  }

  getAgentDashboard(agentId) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const { agentTxs, stats } = this.computeAgentTrackingStats(agent);

    const pendingRequests = this.transactions
      .filter(
        (t) =>
          t.type === 'deposit' &&
          t.status === 'pending' &&
          (t.agentId === agentId ||
            t.agentTelegram?.toLowerCase() === agent.telegramUsername?.toLowerCase() ||
            !t.agentId)
      )
      .map((t) => ({ ...t, railType: this.inferTxRailType(t) }));

    const pendingWithdrawals = this.transactions
      .filter(
        (t) =>
          t.type === 'withdrawal' &&
          t.status === 'pending' &&
          (t.agentId === agentId ||
            t.agentTelegram?.toLowerCase() === agent.telegramUsername?.toLowerCase() ||
            !t.agentId)
      )
      .map((t) => ({ ...t, railType: this.inferTxRailType(t) }));

    const allWithdrawals = agentTxs
      .filter((t) => t.type === 'withdrawal')
      .map((t) => ({ ...t, railType: this.inferTxRailType(t) }))
      .slice(0, 50);

    const completedDeposits = agentTxs
      .filter((t) => t.type === 'deposit' && (t.status === 'approved' || t.status === 'completed'))
      .map((t) => ({ ...t, railType: this.inferTxRailType(t) }))
      .slice(0, 50);

    const recentProcessed = agentTxs
      .filter((t) => t.status !== 'pending')
      .map((t) => ({ ...t, railType: this.inferTxRailType(t) }))
      .slice(0, 40);

    const companyAssets = this.getCompanyAssetMetrics();

    return {
      success: true,
      agent: {
        id: agent.id,
        name: agent.name,
        phone: agent.phone,
        bankName: agent.bankName,
        accountNumber: agent.accountNumber,
        paymentAccounts: agent.paymentAccounts || {},
        recipientName: agent.recipientName || agent.name,
        telegramUsername: agent.telegramUsername,
        commissionRate: agent.commissionRate,
        balance: agent.balance,
        isAvailable: agent.isAvailable !== false,
        availableNote: agent.availableNote || (agent.isAvailable !== false ? 'ክፍት ነው (Available)' : 'ተዘግቷል (Offline)'),
        totalDepositsHandled: stats.totalDepositsAmount,
        totalDepositsCount: stats.totalDepositsCount,
        walletDepositsHandled: stats.walletDepositsAmount,
        walletDepositsCount: stats.walletDepositsCount,
        bankDepositsHandled: stats.bankDepositsAmount,
        bankDepositsCount: stats.bankDepositsCount,
        totalWithdrawalsHandled: stats.totalWithdrawalsAmount,
        totalWithdrawalsCount: stats.totalWithdrawalsCount,
        walletWithdrawalsHandled: stats.walletWithdrawalsAmount,
        walletWithdrawalsCount: stats.walletWithdrawalsCount,
        bankWithdrawalsHandled: stats.bankWithdrawalsAmount,
        bankWithdrawalsCount: stats.bankWithdrawalsCount,
        totalCommissionEarned: stats.totalCommissionEarned,
      },
      stats,
      pendingRequests,
      pendingWithdrawals,
      allWithdrawals,
      completedDeposits,
      recentProcessed,
      companyAssets,
    };
  }

  // Agent Approves / Marks Paid a Player's Withdrawal Request (with optional transaction fee)
  agentApproveWithdrawal(agentId, txId, options = {}) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const tx = this.transactions.find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Withdrawal request not found' };
    if (tx.type !== 'withdrawal') return { success: false, error: 'Transaction is not a withdrawal' };
    if (tx.status !== 'pending') return { success: false, error: `Withdrawal request is already ${tx.status}` };

    const txFee = Math.max(0, Number(options.transactionFee) || 0);
    const standardNetPayout = tx.netPayout !== undefined ? Number(tx.netPayout) : Number(tx.amount) - (Number(tx.cutAmount) || 0);
    const actualPayout = Math.max(0, standardNetPayout - txFee);

    tx.status = 'approved';
    tx.agentId = agent.id;
    tx.agentName = agent.name;
    tx.processedBy = `Agent: ${agent.name}`;
    tx.processedAt = new Date().toLocaleTimeString();
    tx.transactionFee = txFee;
    tx.actualPaidAmount = actualPayout;
    if (options.notes) tx.agentNotes = options.notes;

    // Track for this agent
    agent.totalWithdrawalsHandled = (Number(agent.totalWithdrawalsHandled) || 0) + actualPayout;
    agent.totalWithdrawalsCount = (Number(agent.totalWithdrawalsCount) || 0) + 1;
    agent.totalWithdrawalFees = (Number(agent.totalWithdrawalFees) || 0) + txFee;
    this.saveAgents();
    this.saveTransactions();

    const feeMsg = txFee > 0 ? ` (የባንክ ወጪ ${txFee} ETB ተቀናሽ ተደርጓል)` : '';
    return {
      success: true,
      transaction: tx,
      payout: actualPayout,
      transactionFee: txFee,
      standardNetPayout,
      userId: tx.userId,
      message: `✅ የማውጣት ጥያቄ ${actualPayout} ETB${feeMsg} በወኪል ${agent.name} ጸድቋል!`,
    };
  }

  // Agent Rejects Player's Withdrawal Request and Refunds Balance
  agentRejectWithdrawal(agentId, txId, reason = 'Payment details invalid') {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const tx = this.transactions.find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Withdrawal request not found' };
    if (tx.type !== 'withdrawal') return { success: false, error: 'Transaction is not a withdrawal' };
    if (tx.status !== 'pending') return { success: false, error: `Withdrawal request is already ${tx.status}` };

    tx.status = 'rejected';
    tx.rejectionReason = reason;
    tx.agentId = agent.id;
    tx.agentName = agent.name;
    tx.processedBy = `Agent: ${agent.name}`;
    tx.processedAt = new Date().toLocaleTimeString();

    // Refund player's reserved balance back to mainWallet
    const user = this.gameEngine.users.get(tx.userId);
    if (user) {
      user.mainWallet = (user.mainWallet || 0) + tx.amount;
      this.gameEngine.saveUsers();
    }

    this.saveTransactions();

    return {
      success: true,
      transaction: tx,
      userId: tx.userId,
      refundedAmount: tx.amount,
      playerMainWallet: user ? user.mainWallet : 0,
      message: `የማውጣት ጥያቄ ውድቅ ተደርጓል (${tx.amount} ETB ወደ ተጫዋች ሂሳብ ተመልሷል)`,
    };
  }

  // Agent verifies and approves player's deposit request
  agentVerifyDeposit(agentId, txId) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const tx = this.transactions.find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Deposit request not found' };
    
    // Allow if assigned to agent, matching username, or unassigned
    if (
      tx.agentId &&
      tx.agentId !== agentId &&
      tx.agentTelegram?.toLowerCase() !== agent.telegramUsername?.toLowerCase()
    ) {
      return { success: false, error: 'Request is not assigned to this agent' };
    }
    if (tx.status !== 'pending') return { success: false, error: 'Request is already processed' };

    // Check agent float balance
    if (agent.balance < tx.amount) {
      return {
        success: false,
        error: `Insufficient float balance! You need ${tx.amount} ETB float, but have ${agent.balance} ETB. Please contact Admin to top up your float.`,
      };
    }

    // Deduct agent float
    agent.balance -= tx.amount;
    agent.totalDepositsHandled = (Number(agent.totalDepositsHandled) || 0) + tx.amount;
    agent.totalDepositsCount = (Number(agent.totalDepositsCount) || 0) + 1;

    // Commission earned by agent
    const commission = Math.round(tx.amount * (agent.commissionRate / 100));
    agent.totalCommissionEarned = (Number(agent.totalCommissionEarned) || 0) + commission;

    // Credit player's wallet and persist
    let user = this.gameEngine.users.get(String(tx.userId));
    if (!user) {
      user = {
        id: String(tx.userId),
        username: tx.username || 'AfroPlayer',
        firstName: tx.username || 'Player',
        mainWallet: 0,
        playWallet: 0,
        lockedBonus: 0,
        createdAt: new Date().toISOString(),
      };
      this.gameEngine.users.set(String(tx.userId), user);
    }
    user.mainWallet = (Number(user.mainWallet) || 0) + tx.amount;
    this.gameEngine.saveUsers();

    tx.railType = this.inferTxRailType(tx);
    tx.status = 'approved';
    tx.agentId = agent.id;
    tx.agentName = agent.name;
    tx.processedAt = new Date().toLocaleTimeString();
    tx.processedBy = `Agent: ${agent.name}`;

    this.saveTransactions();
    this.saveAgents();

    return {
      success: true,
      message: `Verified and topped up ${tx.amount} ETB to ${tx.username}! You earned ${commission} ETB commission.`,
      transaction: tx,
      agentBalance: agent.balance,
      commissionEarned: commission,
      playerMainWallet: user.mainWallet,
      userId: tx.userId,
    };
  }

  // Agent rejects deposit request (e.g. money not received)
  agentRejectDeposit(agentId, txId, reason) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const tx = this.transactions.find((t) => t.id === txId);
    if (!tx) return { success: false, error: 'Deposit request not found' };
    if (tx.status !== 'pending') return { success: false, error: 'Request is already processed' };

    tx.railType = this.inferTxRailType(tx);
    tx.status = 'rejected';
    tx.agentId = agent.id;
    tx.agentName = agent.name;
    tx.processedAt = new Date().toLocaleTimeString();
    tx.processedBy = `Agent: ${agent.name}`;
    tx.rejectionReason = reason || 'Deposit payment not received by agent';

    this.saveTransactions();

    return {
      success: true,
      message: `Deposit request for ${tx.amount} ETB rejected.`,
      transaction: tx,
      userId: tx.userId,
    };
  }

  // Agent directly tops up player by ID or Username (from Telegram cash receipt)
  agentTopupDirect(agentId, { playerQuery, amount, note, bankId, railType }) {
    const agent = this.agents.find((a) => a.id === agentId);
    if (!agent) return { success: false, error: 'Agent not found' };

    const num = parseInt(amount);
    if (isNaN(num) || num <= 0) return { success: false, error: 'Invalid amount' };

    if (agent.balance < num) {
      return {
        success: false,
        error: `Insufficient float balance! You need ${num} ETB, but currently have ${agent.balance} ETB float.`,
      };
    }

    // Find player by ID or Username
    const q = (playerQuery || '').trim().toLowerCase();
    let targetUser = null;
    for (const u of this.gameEngine.users.values()) {
      if (
        u.id.toLowerCase() === q ||
        (u.username && u.username.toLowerCase() === q) ||
        (u.username && u.username.toLowerCase() === q.replace('@', ''))
      ) {
        targetUser = u;
        break;
      }
    }

    if (!targetUser) {
      const cleanId = (playerQuery || '').trim().replace('#', '');
      if (cleanId) {
        targetUser = {
          id: cleanId,
          username: 'Player_' + cleanId,
          firstName: 'Player',
          mainWallet: 0,
          playWallet: 0,
          lockedBonus: 0,
          joinedAt: new Date(),
        };
        this.gameEngine.users.set(cleanId, targetUser);
      } else {
        return {
          success: false,
          error: `Player "${playerQuery}" not found. Please provide a valid User ID or Telegram username.`,
        };
      }
    }

    // Deduct agent float
    agent.balance -= num;
    agent.totalDepositsHandled = (Number(agent.totalDepositsHandled) || 0) + num;
    agent.totalDepositsCount = (Number(agent.totalDepositsCount) || 0) + 1;

    // Commission
    const commission = Math.round(num * (agent.commissionRate / 100));
    agent.totalCommissionEarned = (Number(agent.totalCommissionEarned) || 0) + commission;

    // Credit user's main cash wallet and persist
    targetUser.mainWallet = (Number(targetUser.mainWallet) || 0) + num;
    this.gameEngine.saveUsers();

    const matchedBank = bankId && this.bankService ? this.bankService.banks.find((b) => b.id === bankId) : null;
    const effectiveRailType = railType || matchedBank?.railType || 'wallet';

    // Create approved transaction record
    const tx = {
      id: 'tx_ag_topup_' + Date.now(),
      userId: targetUser.id,
      username: targetUser.username,
      type: 'deposit',
      amount: num,
      railType: effectiveRailType,
      bankId: matchedBank?.id || null,
      bankName: matchedBank?.name || (effectiveRailType === 'bank' ? 'Agent Bank Transfer' : 'Agent Wallet Transfer'),
      provider: matchedBank?.name || 'agent_direct_transfer',
      accountNumber: matchedBank
        ? agent.paymentAccounts?.[matchedBank.id]?.accountNumber || agent.phone
        : agent.phone,
      referenceCode: `AG-${Math.floor(10000 + Math.random() * 90000)}`,
      agentId: agent.id,
      agentName: agent.name,
      status: 'approved',
      note: note || 'Direct Telegram Cash Top-up',
      createdAt: new Date().toLocaleTimeString(),
      processedAt: new Date().toLocaleTimeString(),
      processedBy: `Agent: ${agent.name}`,
    };
    this.addTransaction(tx);
    this.saveAgents();

    return {
      success: true,
      message: `Successfully topped up ${num} ETB to ${targetUser.username}! Earned ${commission} ETB commission.`,
      agentBalance: agent.balance,
      playerMainWallet: targetUser.mainWallet,
      commissionEarned: commission,
      transaction: tx,
    };
  }

  // Player submits deposit request assigned to an agent
  playerDepositViaAgent({ userId, agentId, bankId, amount, provider, accountNumber, referenceCode }) {
    const user = this.gameEngine.users.get(String(userId));
    if (!user) return { success: false, error: 'User not found' };

    const bank =
      (bankId && this.bankService?.banks?.find((b) => b.id === bankId)) ||
      (provider && this.bankService?.banks?.find((b) => b.name?.toLowerCase() === provider.toLowerCase())) ||
      null;

    let agent = null;
    let channelAccount = null;

    if (bank) {
      const resolved = this.resolveAgentForChannel(bank, { agentId });
      if (!resolved.success) return resolved;
      agent = resolved.agent;
      channelAccount = resolved.channelAccount;
    } else {
      agent = this.agents.find((a) => a.id === agentId);
      if (!agent) return { success: false, error: 'Selected Agent not found' };
      if (agent.status !== 'active') return { success: false, error: 'Selected agent account is currently inactive' };
      if (agent.isAvailable === false) {
        return {
          success: false,
          error: `ይቅርታ፣ ወኪል ${agent.name} በአሁኑ ሰዓት ክፍት አይደለም (Agent is currently offline/unavailable). እባክዎ ክፍት የሆነ ሌላ ወኪል ይምረጡ።`,
        };
      }
    }

    const num = parseInt(amount);
    if (isNaN(num) || num <= 0) return { success: false, error: 'Invalid deposit amount' };

    const railType = bank ? bank.railType : this.inferTxRailType({ provider, bankId });
    if (bank && this.bankService && accountNumber) {
      const accCheck = this.bankService.validateAccountForRail(railType, accountNumber, bank.name);
      if (!accCheck.valid) return { success: false, error: accCheck.error };
    }

    const cleanRef = (referenceCode || `REF-${Math.floor(100000 + Math.random() * 900000)}`).trim().toUpperCase();
    const refVal = this.validateReference(cleanRef, user.id);
    if (!refVal.valid) {
      return { success: false, error: refVal.error };
    }

    const tx = {
      id: 'tx_ag_dep_' + Date.now(),
      userId: user.id,
      username: user.username,
      type: 'deposit',
      amount: num,
      railType,
      bankId: bank?.id || bankId || null,
      bankName: bank?.name || provider || 'Telebirr',
      provider: bank?.name || provider || 'telebirr',
      accountNumber: accountNumber || 'Unspecified',
      recipientAccount: channelAccount?.accountNumber || bank?.accountNumber || agent.phone,
      recipientName: channelAccount?.recipientName || agent.recipientName || agent.name,
      referenceCode: cleanRef,
      agentId: agent.id,
      agentName: agent.name,
      agentTelegram: agent.telegramUsername,
      status: 'pending',
      createdAt: new Date().toLocaleTimeString(),
      processedAt: null,
    };

    this.addTransaction(tx);

    return {
      success: true,
      message: `Deposit request sent to agent "${agent.name}"! Once the agent verifies the transfer, your balance will be topped up immediately.`,
      transaction: tx,
      agentTelegram: agent.telegramUsername,
      agentPhone: agent.phone,
    };
  }

  // --- House Settings ---
  updateGameSettings(settings) {
    if (settings.stake !== undefined) {
      this.gameEngine.stake = Math.max(1, parseInt(settings.stake));
    }
    if (settings.houseCut !== undefined) {
      this.gameEngine.houseCut = Math.max(0, Math.min(0.5, parseFloat(settings.houseCut)));
    }
    if (settings.countdown !== undefined) {
      this.gameEngine.selectionDuration = Math.max(10, Math.min(300, parseInt(settings.countdown, 10) || 35));
      if (this.gameEngine.state === 'SELECTION') this.gameEngine.countdown = this.gameEngine.selectionDuration;
    }
    if (settings.enableSimulation !== undefined) {
      this.gameEngine.setSimulation(settings.enableSimulation);
    }
    if (settings.maxCartelasPerPlayer !== undefined) {
      this.gameEngine.setMaxCartelasPerPlayer(settings.maxCartelasPerPlayer);
    }
    if (settings.totalCartelas !== undefined) {
      this.gameEngine.setTotalCartelas(settings.totalCartelas);
    }
    if (settings.simulatedBotCount !== undefined) {
      this.gameEngine.setSimulatedBotCount(settings.simulatedBotCount);
    }
    if (settings.voiceLanguage !== undefined) {
      this.gameEngine.setVoiceLanguage(settings.voiceLanguage);
    }
    if (settings.voiceGender !== undefined) {
      this.gameEngine.setVoiceGender(settings.voiceGender);
    }
    if (settings.bonusSettings !== undefined) {
      this.gameEngine.saveBonusSettings(settings.bonusSettings);
    }
    if (settings.supportSettings !== undefined) {
      this.gameEngine.saveSupportSettings(settings.supportSettings);
    }
    this.gameEngine.savePersistentSettings();
    return {
      success: true,
      stake: this.gameEngine.stake,
      houseCut: this.gameEngine.houseCut,
      countdown: this.gameEngine.selectionDuration,
      enableSimulation: this.gameEngine.enableSimulation,
      maxCartelasPerPlayer: this.gameEngine.maxCartelasPerPlayer,
      totalCartelas: this.gameEngine.totalCartelas,
      simulatedBotCount: this.gameEngine.simulatedBotCount,
      voiceLanguage: this.gameEngine.voiceLanguage,
      voiceGender: this.gameEngine.voiceGender,
      bonusSettings: this.gameEngine.bonusSettings,
      supportSettings: this.gameEngine.supportSettings,
    };
  }

  forceNextRound() {
    if (this.gameEngine.callInterval) clearInterval(this.gameEngine.callInterval);
    if (this.gameEngine.timerInterval) clearInterval(this.gameEngine.timerInterval);
    this.gameEngine.startSelectionPhase();
    return { success: true, message: 'New round started immediately' };
  }

  // Clear Test Data (removes all data without touching Admin, Agents, and Payment Methods)
  clearTestData() {
    this.transactions = [];
    this.verifiedReceipts = [];
    this.saveTransactions();
    this.saveVerifiedReceipts();

    // Reset agent transaction counters so ledger matches empty transactions while preserving agent float & payment accounts
    this.agents = this.agents.map((a) => ({
      ...a,
      totalDepositsHandled: 0,
      totalDepositsCount: 0,
      totalWithdrawalsHandled: 0,
      totalWithdrawalsCount: 0,
      totalWithdrawalFees: 0,
      totalCommissionEarned: 0,
    }));
    this.saveAgents();

    if (this.gameEngine) {
      this.gameEngine.history = [];
      this.gameEngine.users.clear();
      this.gameEngine.saveUsers();
      this.gameEngine.takenCartelas.clear();
      this.gameEngine.startSelectionPhase();
    }

    return {
      success: true,
      message: '🧹 All data cleared successfully! (Admin, Agents, and Payment Methods preserved)',
    };
  }
}

module.exports = AdminService;
