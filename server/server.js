require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const BingoGameEngine = require('./gameEngine');
const { CARTELAS } = require('./cartelas');
const { setupTelegramBot } = require('./bot');
const AdminService = require('./adminService');
const BankService = require('./bankService');
const voiceService = require('./voiceService');
const { parseEthiopianSms } = require('./smsParser');
const database = require('./database');

const app = express();
const server = http.createServer(app);

// Socket.io configuration with CORS
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

app.use(cors());
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 4000;
const MINI_APP_URL = process.env.MINI_APP_URL || 'https://afro-bingo-30fz.onrender.com';
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9125335414:AAF5DPadg3Bi25rSHi01sEnjXB20Mb_VAQ8';

// Initialized in startServer() after database.init() loads persistent state
let gameEngine;
let adminService;
let bankService;
let bot = null;
let notifyAgentOnDeposit = () => {};

// --- REST Endpoints ---

// Health & State check for cloud hosting platforms (Render, Koyeb, Docker)
app.get(['/api/state', '/api/health', '/healthz'], (req, res) => {
  res.json({
    status: 'healthy',
    gameId: gameEngine.gameId,
    state: gameEngine.state,
    timestamp: new Date().toISOString(),
  });
});

// User Profile / Auth
app.post('/api/auth/init', (req, res) => {
  const { user, referralCode } = req.body;
  const userData = user || {
    id: 'demo_' + Math.floor(Math.random() * 9000 + 1000),
    first_name: 'Afro_Player',
    username: 'afro_bingo_user',
  };
  const account = gameEngine.getOrCreateUser(userData, referralCode);
  res.json({ success: true, user: account });
});

// Get User Profile
app.get('/api/profile/:userId', (req, res) => {
  const account = gameEngine.users.get(req.params.userId);
  if (!account) return res.status(404).json({ error: 'User not found' });
  res.json(account);
});

// Direct wallet credits are disabled; players must submit a request through a configured method.
app.post('/api/wallet/deposit', (req, res) => {
  res.status(400).json({ error: 'Use a configured payment method to request a deposit.' });
});

// Transfer between Main Wallet and Play Wallet
app.post('/api/wallet/transfer', (req, res) => {
  const { userId, amount, direction } = req.body; // direction: 'main_to_play' | 'play_to_main'
  const user = gameEngine.users.get(String(userId));
  if (!user) return res.status(404).json({ error: 'User not found' });

  const num = parseInt(amount);
  if (!num || num <= 0) return res.status(400).json({ error: 'Invalid amount' });

  if (direction === 'main_to_play') {
    if ((user.mainWallet || 0) < num) return res.status(400).json({ error: 'Insufficient Main Wallet balance' });
    user.mainWallet -= num;
    user.playWallet = (user.playWallet || 0) + num;
  } else {
    if ((user.playWallet || 0) < num) return res.status(400).json({ error: 'Insufficient Play Wallet balance' });
    user.playWallet -= num;
    user.mainWallet = (user.mainWallet || 0) + num;
  }

  gameEngine.saveUsers();
  io.to(`user_${user.id}`).emit('wallet_updated', {
    userId: user.id,
    mainWallet: user.mainWallet,
    playWallet: user.playWallet,
  });

  res.json({
    success: true,
    mainWallet: user.mainWallet,
    playWallet: user.playWallet,
  });
});

// Leaderboard / Scores
app.get('/api/scores', (req, res) => {
  res.json({ leaderboard: gameEngine.leaderboard });
});

// Recent Game History
app.get('/api/history', (req, res) => {
  res.json({ history: gameEngine.history });
});

// User Withdrawal Request (Melbet style with Telegram dispatch & Agent attribution & Company Cut)
app.post('/api/wallet/withdraw', (req, res) => {
  const { userId, amount, provider, accountNumber, fullName, bankId } = req.body;
  const user = gameEngine.users.get(String(userId));
  if (!user) return res.status(404).json({ error: 'User not found' });

  const num = parseInt(amount);
  if (!num || num <= 0) return res.status(400).json({ error: 'Invalid withdrawal amount' });

  const bank = bankService.banks.find((b) => b.id === bankId || b.name === provider);
  if (!bank || !bank.enabled || bank.allowWithdrawal === false) {
    return res.status(400).json({ error: 'This withdrawal method is unavailable.' });
  }
  const min = bank.minWithdrawal || 50;
  const max = bank.maxWithdrawal || 50000;

  if (num < min) {
    return res.status(400).json({ error: `Minimum withdrawal amount is ${min} ETB` });
  }
  if (num > max) {
    return res.status(400).json({ error: `Maximum withdrawal amount is ${max} ETB` });
  }
  if (user.mainWallet < num) {
    return res.status(400).json({ error: 'Insufficient Main Wallet balance' });
  }

  const cleanAcc = (accountNumber || '').trim();
  if (!cleanAcc) {
    return res.status(400).json({ error: 'Receiving phone or account number is required' });
  }
  const accountValidation = bankService.validateAccountForRail(bank.railType, cleanAcc, bank.name);
  if (!accountValidation.valid) return res.status(400).json({ error: accountValidation.error });

  const cleanName = (fullName || '').trim();
  if (!cleanName || cleanName.split(/\s+/).length < 2) {
    return res.status(400).json({ error: 'Full recipient name (at least 2 words) is required' });
  }

  const agentTelegram = String(bank.withdrawalAgentTelegram || bank.agentTelegram || '').replace('@', '');
  const targetAgent = adminService.agents.find(
    (a) => a.status === 'active' && agentTelegram && a.telegramUsername?.toLowerCase() === agentTelegram.toLowerCase()
  ) || adminService.agents.find((a) => a.status === 'active');
  if (!targetAgent) return res.status(400).json({ error: 'No active agent can process withdrawals yet.' });

  // Deduct/Reserve gross amount from user's main wallet
  user.mainWallet -= num;
  gameEngine.saveUsers();

  // Calculate Company Cut Down and Net Payable to Player
  const cutPercent = adminService.withdrawalCutPercent || 10;
  const cutAmount = Math.round(num * (cutPercent / 100));
  const netPayout = num - cutAmount;

  const refCode = `W-${Math.floor(10000 + Math.random() * 90000)}`;

  const tx = {
    id: 'tx_w_' + Date.now(),
    userId: user.id,
    username: user.username,
    fullName: cleanName,
    type: 'withdrawal',
    amount: num, // Gross requested amount
    cutPercent, // Company cut %
    cutAmount, // Company cut amount
    netPayout, // Net amount to be paid to player
    provider: bank.name,
    bankId: bank.id,
    accountNumber: cleanAcc,
    referenceCode: refCode,
    status: 'pending',
    agentId: targetAgent ? targetAgent.id : null,
    agentName: targetAgent ? targetAgent.name : null,
    agentTelegram,
    createdAt: new Date().toLocaleTimeString(),
    processedAt: null,
  };

  adminService.addTransaction(tx);

  // Real-time broadcasts
  io.emit('transactions_updated');
  io.emit('agent_dashboard_updated', { agentId: targetAgent?.id });
  io.emit('new_withdrawal_request', { tx });
  io.to(`user_${user.id}`).emit('wallet_updated', {
    userId: user.id,
    mainWallet: user.mainWallet,
    playWallet: user.playWallet,
  });

  const telegramMsg = `💸 *አዲስ የቢንጎ ገንዘብ ማውጣት ጥያቄ (New Bingo Withdrawal)*
━━━━━━━━━━━━━━━━━━━━
👤 *የተጠቃሚ መለያ (Player ID):* \`${user.id}\`
🏷️ *የተጠቃሚ ስም:* ${cleanName} (@${user.username})
💰 *የተጠየቀው መጠን (Gross Amount):* *${num} ETB*
✂️ *የድርጅት ቅናሽ (Company Cut ${cutPercent}%):* *-${cutAmount} ETB*
💵 *ለተጫዋቹ የሚላከው (Net Payable):* *${netPayout} ETB*
🏦 *የክፍያ ዘዴ (Method):* ${bank.name}
📱 *የተቀባይ ስልክ/አካውንት (Account):* \`${cleanAcc}\`
🔖 *የማጣቀሻ ኮድ (Ref):* \`${refCode}\`
━━━━━━━━━━━━━━━━━━━━
እባክዎ የተጣራውን *${netPayout} ETB* ልከው በCashier / Agent Portal ያጽድቁልኝ! አመሰግናለሁ 🙏`;

  const telegramUrl = `https://t.me/${agentTelegram}?text=${encodeURIComponent(telegramMsg)}`;

  res.json({
    success: true,
    message: `Withdrawal request for ${num} ETB submitted (Net payout: ${netPayout} ETB after ${cutAmount} ETB company cut)! Awaiting cashier approval.`,
    grossAmount: num,
    cutPercent,
    cutAmount,
    netPayout,
    mainWallet: user.mainWallet,
    playWallet: user.playWallet,
    playerId: user.id,
    telegramUrl,
    transaction: tx,
  });
});

// ================= ADMIN API ROUTES =================

// Admin Login
app.post('/api/admin/login', (req, res) => {
  const { pin } = req.body;
  const result = adminService.login(pin);
  if (result.success) {
    res.json(result);
  } else {
    res.status(401).json(result);
  }
});

// Middleware for Admin protected routes
const requireAdmin = (req, res, next) => adminService.verifyAuth(req, res, next);

// Admin Stats
app.get('/api/admin/stats', requireAdmin, (req, res) => {
  res.json(adminService.getDashboardStats());
});

// Payments List
app.get('/api/admin/payments', requireAdmin, (req, res) => {
  const { status, type } = req.query;
  res.json({ payments: adminService.getPayments({ status, type }) });
});

app.delete('/api/admin/payments/:id', requireAdmin, (req, res) => {
  res.json(adminService.deletePayment(req.params.id));
});

// Approve Payment
app.post('/api/admin/payments/:id/approve', requireAdmin, (req, res) => {
  const result = adminService.approvePayment(req.params.id);
  if (result.success && result.transaction) {
    const user = gameEngine.users.get(result.transaction.userId);
    if (user) {
      gameEngine.saveUsers();
      io.to(`user_${user.id}`).emit('wallet_updated', {
        userId: user.id,
        mainWallet: user.mainWallet,
        playWallet: user.playWallet,
        message: `✅ ተቀማጭዎ ${result.transaction.amount} ETB በአድሚን ጸድቋል!`,
      });
      io.emit('wallet_updated', {
        userId: user.id,
        mainWallet: user.mainWallet,
        playWallet: user.playWallet,
      });
    }
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Reject Payment
app.post('/api/admin/payments/:id/reject', requireAdmin, (req, res) => {
  const { reason } = req.body;
  const result = adminService.rejectPayment(req.params.id, reason);
  res.json(result);
});

// Manual Balance Adjustment
app.post('/api/admin/payments/adjust', requireAdmin, (req, res) => {
  const { userId, amount, walletType, note } = req.body;
  const result = adminService.manualBalanceAdjust(userId, amount, walletType, note);
  if (result.success && result.user) {
    gameEngine.saveUsers();
    io.to(`user_${result.user.id}`).emit('wallet_updated', {
      userId: result.user.id,
      mainWallet: result.user.mainWallet,
      playWallet: result.user.playWallet,
      message: `🔔 የሂሳብ ማስተካከያ ተደርጓል: ${amount > 0 ? '+' : ''}${amount} ETB (${note || ''})`,
    });
    io.emit('wallet_updated', {
      userId: result.user.id,
      mainWallet: result.user.mainWallet,
      playWallet: result.user.playWallet,
    });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Players List
app.get('/api/admin/players', requireAdmin, (req, res) => {
  const { search } = req.query;
  res.json({ players: adminService.getPlayers(search) });
});

// Update Player Status (active, suspended, banned)
app.post('/api/admin/players/:id/status', requireAdmin, (req, res) => {
  const { status } = req.body;
  const result = adminService.updatePlayerStatus(req.params.id, status);
  res.json(result);
});

// Agents List
app.get('/api/admin/agents', requireAdmin, (req, res) => {
  res.json({ agents: adminService.getAgents() });
});

// Agent Detailed Ledger & Deposit/Withdrawal Tracking
app.get('/api/admin/agents/:id/ledger', requireAdmin, (req, res) => {
  const result = adminService.getAgentLedger(req.params.id);
  res.json(result);
});

// Create Agent
app.post('/api/admin/agents/create', requireAdmin, (req, res) => {
  const result = adminService.createAgent(req.body);
  res.json(result);
});

app.delete('/api/admin/agents/:id', requireAdmin, (req, res) => {
  const result = adminService.deleteAgent(req.params.id);
  if (result.success) io.emit('agents_updated');
  res.json(result);
});

// Top-up Agent Float
app.post('/api/admin/agents/:id/credit', requireAdmin, (req, res) => {
  const { amount } = req.body;
  const result = adminService.creditAgentFloat(req.params.id, amount);
  res.json(result);
});

// Toggle Agent Status (active / inactive)
app.post('/api/admin/agents/:id/toggle', requireAdmin, (req, res) => {
  const result = adminService.toggleAgentStatus(req.params.id);
  io.emit('agents_updated');
  res.json(result);
});

// Admin Toggle Agent Availability (online / offline / accepting deposits)
app.post('/api/admin/agents/:id/toggle-availability', requireAdmin, (req, res) => {
  const { isAvailable, note } = req.body;
  const result = adminService.toggleAgentAvailability(req.params.id, isAvailable, note);
  if (result.success) {
    io.emit('agent_availability_changed', {
      agentId: req.params.id,
      isAvailable: result.agent.isAvailable,
      availableNote: result.agent.availableNote,
      agent: result.agent,
    });
    io.emit('agents_updated');
    res.json(result);
  } else {
    res.status(400).json(result);
  }
});

// Update Agent Details (phone, account number, bank, commission, etc.)
app.put('/api/admin/agents/:id', requireAdmin, (req, res) => {
  const result = adminService.updateAgent(req.params.id, req.body);
  res.json(result);
});

// Toggle Simulation On/Off
app.post('/api/admin/simulation', requireAdmin, (req, res) => {
  const { enabled } = req.body;
  const state = gameEngine.setSimulation(enabled);
  res.json({ success: true, enableSimulation: state });
});

// ================= BANK & PAYMENT SYSTEMS (MELBET STYLE) =================

// Public list of supported banks for player deposit screen
app.get('/api/banks/public', (req, res) => {
  res.json({ banks: bankService.getPublicBanks() });
});

// Public list of supported banks for player withdrawal screen
app.get('/api/banks/withdrawal', (req, res) => {
  res.json({ banks: bankService.getPublicWithdrawalBanks() });
});

// Admin get all banks configuration
app.get('/api/admin/banks', requireAdmin, (req, res) => {
  res.json({ banks: bankService.getAllBanks() });
});

// Admin update bank details (accountNumber, recipientName, agentTelegram, etc.)
app.put('/api/admin/banks/:id', requireAdmin, (req, res) => {
  const result = bankService.updateBank(req.params.id, req.body);
  res.json(result);
});

// Admin add new bank
app.post('/api/admin/banks', requireAdmin, (req, res) => {
  const result = bankService.addBank(req.body);
  res.json(result);
});

app.delete('/api/admin/banks/:id', requireAdmin, (req, res) => {
  const result = bankService.deleteBank(req.params.id);
  if (result.success) adminService.removePaymentMethodFromAgents(req.params.id);
  res.json(result);
});

// Admin toggle bank enabled/disabled
app.post('/api/admin/banks/:id/toggle', requireAdmin, (req, res) => {
  const result = bankService.toggleBank(req.params.id);
  res.json(result);
});

// Player confirms deposit (Melbet style: copies ID & generates Telegram dispatch to Agent)
app.post('/api/wallet/deposit-request', (req, res) => {
  const { userId, amount, bankId, agentId: reqAgentId, senderRailType, senderProvider, senderAccount, senderName, receiptRef, rawSms, receiptImage } = req.body;
  const user = gameEngine.users.get(String(userId));
  if (!user) return res.status(404).json({ error: 'User not found' });
  const bank = bankService.banks.find((b) => b.id === bankId);
  if (!bank || !bank.enabled || bank.allowDeposit === false) {
    return res.status(400).json({ error: 'This deposit method is unavailable.' });
  }

  const num = parseInt(amount);
  if (!num || isNaN(num) || num <= 0) {
    return res.status(400).json({ error: 'Invalid deposit amount' });
  }
  if (num < (bank.minAmount || 25)) {
    return res.status(400).json({ error: `Minimum deposit amount is ${bank.minAmount || 25} ETB` });
  }
  if (num > (bank.maxAmount || 50000)) {
    return res.status(400).json({ error: `Maximum deposit amount is ${(bank.maxAmount || 50000).toLocaleString()} ETB` });
  }

  if (senderRailType !== 'wallet' && senderRailType !== 'bank') {
    return res.status(400).json({ error: 'Choose whether you paid from a wallet or bank account.' });
  }
  const cleanSenderAccount = String(senderAccount || '').trim().replace(/\s+/g, '');
  const cleanSenderName = String(senderName || '').trim();
  const cleanSenderProvider = String(senderProvider || '').trim();
  if (!cleanSenderName || cleanSenderName.length > 100) {
    return res.status(400).json({ error: 'Enter the account holder name shown on the sending account.' });
  }
  if (!cleanSenderProvider || cleanSenderProvider.length > 80) {
    return res.status(400).json({ error: 'Enter the wallet or bank name you paid from.' });
  }
  const senderAccountValidation = bankService.validateAccountForRail(senderRailType, cleanSenderAccount, cleanSenderProvider);
  if (!senderAccountValidation.valid) return res.status(400).json({ error: senderAccountValidation.error });

  // Smart Reference Parsing (auto-extracts reference ID if full SMS was pasted)
  let refCode = (receiptRef || rawSms || '').trim();
  const parsedRef = parseEthiopianSms(refCode || rawSms || '');
  if (parsedRef.referenceCode) {
    refCode = parsedRef.referenceCode.toUpperCase();
  } else if (!refCode) {
    refCode = `REF-${Math.floor(100000 + Math.random() * 900000)}`;
  } else {
    refCode = refCode.toUpperCase();
  }

  // --- ANTI-FRAUD: Validate Transaction Reference (Do not expose internal details) ---
  const refValidation = adminService.validateReference(refCode, user.id);
  if (!refValidation.valid) {
    return res.status(400).json({
      error: refValidation.error || 'ይህ የትራንዛክሽን መለያ ቁጥር ተቀባይነት የለውም፤ እባክዎ ትክክለኛ የከፈሉበትን ደረሰኝ መለያ ያስገቡ (Invalid transaction reference).',
    });
  }

  const agentResult = adminService.resolveAgentForChannel(bank, { agentId: reqAgentId || null });
  if (!agentResult.success) return res.status(400).json(agentResult);
  const { agent, channelAccount } = agentResult;
  const agentId = agent.id;
  const agentTelegram = agent.telegramUsername || '';
  const recipientAccount = channelAccount.accountNumber;
  const recipientName = channelAccount.recipientName;

  // --- AUTO-VERIFICATION MATCH AGAINST AGENT INCOMING SMS ---
  const matchedReceipt = adminService.consumeVerifiedReceipt(refCode, num);
  const isAutoApproved = !!matchedReceipt;

  let initialStatus = isAutoApproved ? 'approved' : 'pending';
  let processedAt = isAutoApproved ? new Date().toLocaleTimeString() : null;
  let processedBy = isAutoApproved
    ? `Auto-Verified via ${matchedReceipt.provider === 'cbe' ? 'CBE' : 'Telebirr'} SMS`
    : null;

  if (isAutoApproved) {
    // Credit player wallet immediately
    user.mainWallet = (user.mainWallet || 0) + num;
    gameEngine.saveUsers();

    // Deduct agent float and award commission
    if (agent.balance >= num) {
      agent.balance -= num;
      agent.totalDepositsHandled = (Number(agent.totalDepositsHandled) || 0) + num;
      agent.totalDepositsCount = (Number(agent.totalDepositsCount) || 0) + 1;
      const commission = Math.round(num * (agent.commissionRate / 100));
      agent.totalCommissionEarned = (Number(agent.totalCommissionEarned) || 0) + commission;
      adminService.saveAgents();
    }
  }

  const tx = {
    id: 'tx_dep_' + Date.now(),
    userId: user.id,
    username: user.username,
    type: 'deposit',
    amount: num,
    provider: bank.name,
    accountNumber: cleanSenderAccount,
    senderAccount: cleanSenderAccount,
    senderName: cleanSenderName,
    senderProvider: cleanSenderProvider,
    senderRailType,
    referenceCode: refCode,
    receiptImage: receiptImage || null,
    bankId: bank.id,
    bankName: bank.name,
    recipientAccount,
    recipientName,
    agentId,
    agentTelegram,
    agentName: agent.name || 'Official Agent',
    status: initialStatus,
    createdAt: new Date().toLocaleTimeString(),
    processedAt,
    processedBy,
    autoApproved: isAutoApproved,
  };

  adminService.addTransaction(tx);

  if (isAutoApproved) {
    // Notify player in real-time
    io.emit('wallet_updated', {
      userId: user.id,
      mainWallet: user.mainWallet,
      message: `✅ ተቀማጭዎ ${num} ETB በቴሌብር መልእክት ወዲያውኑ ተረጋግጦ ገቢ ሆኗል (Auto-approved instantly)!`,
    });
    io.emit('transactions_updated');

    return res.json({
      success: true,
      autoApproved: true,
      message: `✅ ተቀማጭዎ ${num} ETB በቴሌብር መልእክት ወዲያውኑ ተረጋግጦ ገቢ ሆኗል (Auto-Approved Instantly)!`,
      transaction: tx,
      playerId: user.id,
      mainWallet: user.mainWallet,
    });
  }

  // 1. Instantly notify Agent Portal via real-time WebSocket
  io.emit('new_deposit_request', {
    tx,
    agentId,
    agentTelegram,
    alert: `🔔 አዲስ ተቀማጭ ጥያቄ፡ ${num} ETB ከ ${cleanSenderName} (${cleanSenderProvider})`,
  });
  io.emit('transactions_updated');

  // 2. Instantly notify Agent via Telegram bot (if agent interacted with bot)
  if (notifyAgentOnDeposit) {
    notifyAgentOnDeposit(tx);
  }

  // Prefilled message for Agent Telegram chat
  const telegramMessage = `🎰 *አዲስ የቢንጎ ተቀማጭ ጥያቄ (New Bingo Deposit)*
━━━━━━━━━━━━━━━━━━━━━
👤 *የተጠቃሚ መለያ (Player ID):* \`${user.id}\`
🏷️ *Username:* @${user.username || 'AfroPlayer'}
💰 *የገንዘብ መጠን (Amount):* *${num} ETB*
🏦 *የባንክ ዘዴ (Method):* ${bank.name}
💳 *የተከፈለበት (Paid from):* ${cleanSenderProvider} (${senderRailType === 'wallet' ? 'Wallet' : 'Bank'})
👤 *የላኪ ስም (Sender name):* ${cleanSenderName}
🔢 *የላኪ ሂሳብ (Sender account):* \`${cleanSenderAccount}\`
🔢 *የትራንዛክሽን ኮድ (Ref):* \`${refCode}\`
━━━━━━━━━━━━━━━━━━━━━
እባክዎ ሂሳብዎን ፈትሸው በAgent Portal ቶሎ ያስገቡልኝ! አመሰግናለሁ 🙏`;

  const telegramUrl = agentTelegram ? `https://t.me/${agentTelegram}?text=${encodeURIComponent(telegramMessage)}` : null;

  res.json({
    success: true,
    autoApproved: false,
    message: `Deposit request created! Money will be credited once Agent approves.`,
    transaction: tx,
    playerId: user.id,
    telegramUrl,
    agentTelegram,
  });
});

// ================= PUBLIC AGENT & DEPOSIT ROUTES =================

// Public active agents list for players
app.get('/api/agents/public', (req, res) => {
  res.json({ agents: adminService.getPublicAgents() });
});

// Player deposits money to Agent
app.post('/api/wallet/deposit-via-agent', (req, res) => {
  const result = adminService.playerDepositViaAgent(req.body);
  res.json(result);
});

// ================= AGENT PORTAL ROUTES =================

// Agent Login (Phone + PIN)
app.post('/api/agent/login', (req, res) => {
  const { phone, pin } = req.body;
  const result = adminService.agentLogin(phone, pin);
  if (result.success) {
    res.json(result);
  } else {
    res.status(401).json(result);
  }
});

// Agent Dashboard (Float, earnings, pending deposits)
app.get('/api/agent/:id/dashboard', (req, res) => {
  const result = adminService.getAgentDashboard(req.params.id);
  res.json(result);
});

// Agent / Android SMS Gateway posts incoming Telebirr or CBE SMS for Auto-Verification
app.post('/api/agent/incoming-sms', (req, res) => {
  const { text, smsText, message, agentId } = req.body;
  const rawSms = text || smsText || message || '';
  if (!rawSms) return res.status(400).json({ error: 'SMS message text is required' });

  const result = adminService.recordIncomingSms(rawSms, agentId);
  if (result.autoApproved) {
    gameEngine.saveUsers();
    io.emit('wallet_updated', {
      userId: result.userId,
      mainWallet: result.playerMainWallet,
      message: `✅ ተቀማጭዎ ${result.transaction.amount} ETB ወዲያውኑ በቴሌብር መልእክት ተረጋግጦ ገቢ ሆኗል!`,
    });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Get Verified Incoming Receipts
app.get('/api/agent/:id/verified-receipts', (req, res) => {
  res.json({ receipts: adminService.verifiedReceipts.slice(0, 50) });
});

// Agent Toggles their Own Availability (Online/Offline)
app.post('/api/agent/:id/toggle-availability', (req, res) => {
  const { isAvailable, note } = req.body;
  const result = adminService.toggleAgentAvailability(req.params.id, isAvailable, note);
  if (result.success) {
    io.emit('agent_availability_changed', {
      agentId: req.params.id,
      isAvailable: result.agent.isAvailable,
      availableNote: result.agent.availableNote,
      agent: result.agent,
    });
    io.emit('agents_updated');
    res.json(result);
  } else {
    res.status(400).json(result);
  }
});

// Agent Verifies and Tops up Player Deposit Request
app.post('/api/agent/:id/verify-deposit', (req, res) => {
  const { txId } = req.body;
  const result = adminService.agentVerifyDeposit(req.params.id, txId);
  if (result.success) {
    gameEngine.saveUsers();
    // Notify player in real-time
    io.emit('wallet_updated', {
      userId: result.userId,
      mainWallet: result.playerMainWallet,
      message: `✅ ተቀማጭዎ ${result.transaction.amount} ETB በወኪል ${req.params.id} ጸድቋል!`,
    });
    io.to(`user_${result.userId}`).emit('wallet_updated', {
      userId: result.userId,
      mainWallet: result.playerMainWallet,
      message: `✅ ተቀማጭዎ ${result.transaction.amount} ETB በወኪል ${req.params.id} ጸድቋል!`,
    });
    io.emit('agent_dashboard_updated', { agentId: req.params.id });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Agent Rejects Player Deposit Request
app.post('/api/agent/:id/reject-deposit', (req, res) => {
  const { txId, reason } = req.body;
  const result = adminService.agentRejectDeposit(req.params.id, txId, reason);
  if (result.success) {
    io.emit('agent_dashboard_updated', { agentId: req.params.id });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Agent Directly Tops up Player (Cash on Telegram)
app.post('/api/agent/:id/topup-direct', (req, res) => {
  const { playerQuery, amount, note } = req.body;
  const result = adminService.agentTopupDirect(req.params.id, { playerQuery, amount, note });
  if (result.success) {
    gameEngine.saveUsers();
    // Notify player in real-time
    io.emit('wallet_updated', {
      userId: result.transaction.userId,
      mainWallet: result.playerMainWallet,
      message: `✅ ${result.transaction.amount} ETB በወኪል ተሞልቶልዎታል!`,
    });
    io.to(`user_${result.transaction.userId}`).emit('wallet_updated', {
      userId: result.transaction.userId,
      mainWallet: result.playerMainWallet,
      message: `✅ ${result.transaction.amount} ETB በወኪል ተሞልቶልዎታል!`,
    });
    io.emit('agent_dashboard_updated', { agentId: req.params.id });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Agent Approves / Marks Paid a Player Withdrawal Request
app.post('/api/agent/:id/approve-withdrawal', (req, res) => {
  const { txId, transactionFee, notes } = req.body;
  const result = adminService.agentApproveWithdrawal(req.params.id, txId, { transactionFee, notes });
  if (result.success) {
    gameEngine.saveUsers();
    // Real-time notifications
    io.to(`user_${result.userId}`).emit('wallet_updated', {
      userId: result.userId,
      message: `✅ የማውጣት ጥያቄዎ ${result.payout} ETB በወኪል ተልኮልዎታል!`,
    });
    io.emit('agent_dashboard_updated', { agentId: req.params.id });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Admin Direct Approval of Withdrawal Request
app.post('/api/admin/approve-withdrawal', requireAdmin, (req, res) => {
  const { txId, transactionFee, notes } = req.body;
  const adminAgent = adminService.agents[0] || { id: 'admin', name: 'Super Admin' };
  const result = adminService.agentApproveWithdrawal(adminAgent.id, txId, { transactionFee, notes });
  if (result.success) {
    gameEngine.saveUsers();
    io.to(`user_${result.userId}`).emit('wallet_updated', {
      userId: result.userId,
      message: `✅ የማውጣት ጥያቄዎ ${result.payout} ETB ተልኮልዎታል!`,
    });
    io.emit('transactions_updated');
    io.emit('agent_dashboard_updated');
  }
  res.json(result);
});

// Agent Rejects Player Withdrawal Request (Funds refunded to player)
app.post('/api/agent/:id/reject-withdrawal', (req, res) => {
  const { txId, reason } = req.body;
  const result = adminService.agentRejectWithdrawal(req.params.id, txId, reason);
  if (result.success) {
    gameEngine.saveUsers();
    // Real-time notifications of refund
    io.to(`user_${result.userId}`).emit('wallet_updated', {
      userId: result.userId,
      mainWallet: result.playerMainWallet,
      message: `⚠️ የማውጣት ጥያቄዎ ውድቅ ተደርጓል (${result.refundedAmount} ETB ወደ ሂሳብዎ ተመልሷል)`,
    });
    io.emit('wallet_updated', {
      userId: result.userId,
      mainWallet: result.playerMainWallet,
    });
    io.emit('agent_dashboard_updated', { agentId: req.params.id });
    io.emit('transactions_updated');
  }
  res.json(result);
});

// Company Financial Assets API for Admin and Agents
app.get('/api/admin/company-assets', (req, res) => {
  res.json({
    success: true,
    assets: adminService.getCompanyAssetMetrics(),
  });
});

// Update Withdrawal Cut Rate
app.post('/api/admin/withdrawal-cut', requireAdmin, (req, res) => {
  const { cutPercent } = req.body;
  const num = parseFloat(cutPercent);
  if (isNaN(num) || num < 0 || num > 50) {
    return res.status(400).json({ error: 'Cut percent must be between 0% and 50%' });
  }
  adminService.setWithdrawalCutPercent(num);
  res.json({ success: true, withdrawalCutPercent: num });
});

// Get Game Settings
app.get('/api/admin/game-settings', requireAdmin, (req, res) => {
  res.json({
    stake: gameEngine.stake,
    houseCut: gameEngine.houseCut,
    countdown: gameEngine.selectionDuration,
    enableSimulation: gameEngine.enableSimulation,
    maxCartelasPerPlayer: gameEngine.maxCartelasPerPlayer,
    totalCartelas: gameEngine.totalCartelas,
    simulatedBotCount: gameEngine.simulatedBotCount,
    voiceLanguage: gameEngine.voiceLanguage,
    voiceGender: gameEngine.voiceGender,
    bonusSettings: gameEngine.bonusSettings,
    supportSettings: gameEngine.supportSettings,
    state: gameEngine.state,
    gameId: gameEngine.gameId,
  });
});

// Update Game Settings
app.post('/api/admin/game-settings', requireAdmin, (req, res) => {
  const result = adminService.updateGameSettings(req.body);
  res.json(result);
});

// Support Settings Endpoints (Public & Admin)
app.get('/api/support-settings', (req, res) => {
  res.json(gameEngine.supportSettings);
});

app.get('/api/admin/support-settings', requireAdmin, (req, res) => {
  res.json(gameEngine.supportSettings);
});

app.post('/api/admin/support-settings', requireAdmin, (req, res) => {
  const success = gameEngine.saveSupportSettings(req.body);
  res.json({ success, supportSettings: gameEngine.supportSettings });
});

// Direct Bonus Settings Endpoints
app.get('/api/admin/bonus-settings', requireAdmin, (req, res) => {
  res.json(gameEngine.bonusSettings);
});

app.post('/api/admin/bonus-settings', requireAdmin, (req, res) => {
  const success = gameEngine.saveBonusSettings(req.body);
  res.json({ success, bonusSettings: gameEngine.bonusSettings });
});

// User Referral Details
app.get('/api/user/:userId/referral', (req, res) => {
  const user = gameEngine.users.get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const botUsername = 'afrima_bingo_bot';
  res.json({
    userId: user.id,
    referralCode: `ref_${user.id}`,
    referralLink: `https://t.me/${botUsername}?start=ref_${user.id}`,
    referralsCount: user.referralsCount || 0,
    referralHistory: user.referralHistory || [],
    bonusSettings: gameEngine.bonusSettings,
  });
});

// Force Next Round
app.post('/api/admin/game/force-next', requireAdmin, (req, res) => {
  const result = adminService.forceNextRound();
  res.json(result);
});

// Clear Test Data (Reset transactions and round history without deleting users)
app.post('/api/admin/clear-test-data', requireAdmin, (req, res) => {
  const result = adminService.clearTestData();
  io.emit('transactions_updated');
  io.emit('agent_dashboard_updated');
  io.emit('game_state', gameEngine.getClientState());
  res.json(result);
});

// Get Cartela details
app.get('/api/cartela/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const cartela = CARTELAS[id];
  if (!cartela) return res.status(404).json({ error: 'Cartela not found' });
  res.json(cartela);
});

// Current Game State
app.get('/api/game/state', (req, res) => {
  const userId = req.query.userId;
  res.json(gameEngine.getClientState(userId));
});

// Real Human Voice Audio Caller Endpoint (Plays 100% reliably in Telegram WebApp)
app.get('/api/voice/ball/:id', async (req, res) => {
  const { id } = req.params;
  const lang = req.query.lang || gameEngine.voiceLanguage || 'am';
  const gender = req.query.gender || gameEngine.voiceGender || 'female';

  try {
    const audioPath = await voiceService.getAudioFile(id, lang, gender);
    if (!audioPath || !fs.existsSync(audioPath)) {
      return res.status(404).send('Audio not found');
    }
    res.set({
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'public, max-age=604800, immutable',
      'Accept-Ranges': 'bytes',
    });
    res.sendFile(audioPath);
  } catch (err) {
    res.status(500).send('Voice error');
  }
});

// Prewarm voice calls in background
setTimeout(() => {
  voiceService.prewarm().catch(() => {});
}, 3000);

// --- Socket.IO Event Handlers ---
io.on('connection', (socket) => {
  let currentUserId = null;

  socket.on('join_game', (userData) => {
    const user = gameEngine.getOrCreateUser(userData || {}, userData?.referralCode);
    currentUserId = user.id;
    socket.join(`user_${user.id}`);
    socket.emit('game_init', gameEngine.getClientState(user.id));
  });

  socket.on('select_cartela', ({ cartelaId }) => {
    if (!currentUserId) return;
    const result = gameEngine.selectCartela(currentUserId, cartelaId);
    socket.emit('cartela_select_result', result);
  });

  socket.on('claim_bingo', ({ cartelaId }) => {
    if (!currentUserId) return;
    const result = gameEngine.claimBingo(currentUserId, cartelaId);
    socket.emit('claim_bingo_result', result);
  });

  socket.on('disconnect', () => {
    // Player disconnected
  });
});

// Persistence & Backup Endpoints for Admin
app.get('/api/admin/storage-status', requireAdmin, (req, res) => {
  res.json({
    success: true,
    storage: database.getStorageStatus(),
    counts: {
      players: gameEngine.users.size,
      agents: adminService.agents.length,
      paymentMethods: bankService.banks.length,
      transactions: adminService.transactions.length,
    },
  });
});

app.get('/api/admin/backup', requireAdmin, (req, res) => {
  const snapshot = database.exportAllSettings();
  res.json({ success: true, backup: snapshot });
});

app.post('/api/admin/restore', requireAdmin, async (req, res) => {
  try {
    const importedCount = database.importAllSettings(req.body);
    await database.flush();

    // Reload in-memory services from restored store
    gameEngine.users.clear();
    gameEngine.loadUsers();
    gameEngine.loadPersistentSettings();
    adminService.transactions = database.getSetting('transactions') || [];
    adminService.verifiedReceipts = database.getSetting('verified_receipts') || [];
    adminService.withdrawalCutPercent = Number(database.getSetting('withdrawal_cut_percent') ?? 10);
    adminService.agents = (database.getSetting('agents') || []).map((a) => adminService.normalizeAgentRecord(a, []));
    bankService.banks = (database.getSetting('payment_methods') || []).map((b) => bankService.normalizeBankRecord(b));
    adminService.setBankService(bankService);

    io.emit('agents_updated');
    io.emit('transactions_updated');
    io.emit('game_state', gameEngine.getClientState());

    res.json({
      success: true,
      importedCount,
      message: `✅ Restored ${importedCount} data collections successfully!`,
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message || 'Invalid backup file' });
  }
});

// Serve frontend in production/dist
const clientDist = path.join(__dirname, '../client/dist');
app.use(express.static(clientDist));
app.use((req, res) => {
  res.sendFile(path.join(clientDist, 'index.html'));
});

async function startServer() {
  await database.init();

  gameEngine = new BingoGameEngine(io);
  adminService = new AdminService(gameEngine);
  bankService = new BankService(adminService);
  if (typeof adminService.setBankService === 'function') {
    adminService.setBankService(bankService);
  }

  const botSetup = setupTelegramBot(BOT_TOKEN, MINI_APP_URL, adminService, bankService, io, gameEngine);
  bot = botSetup.bot;
  notifyAgentOnDeposit = botSetup.notifyAgentOnDeposit || (() => {});

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 [Nam Afro Bingo] Server running on http://localhost:${PORT}`);
  });
}

async function handleShutdown(signal) {
  console.log(`\n[Server] Received ${signal}, flushing persistent database writes...`);
  await database.flush();
  process.exit(0);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

startServer().catch((err) => {
  console.error('❌ Fatal startup error:', err);
  process.exit(1);
});
