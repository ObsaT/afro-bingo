// Bank and Payment Systems Configuration & Management
// Industry-standard separation of Mobile Money Wallets ('wallet') vs Commercial Banks ('bank')
const database = require('./database');

const WALLET_IDENTIFIERS = ['telebirr', 'cbe_birr', 'cbebirr', 'ebirr', 'e_birr', 'mpesa', 'amole', 'kacha', 'wallet'];
const MAX_LOGO_DATA_LENGTH = 1_400_000;

function isValidLogoData(logoUrl) {
  return (
    logoUrl === undefined ||
    logoUrl === '' ||
    (typeof logoUrl === 'string' &&
      logoUrl.length <= MAX_LOGO_DATA_LENGTH &&
      /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(logoUrl))
  );
}

class BankService {
  constructor(adminService) {
    this.adminService = adminService;

    // Payment methods are managed in the database and start empty for a new installation.
    this.banks = database.getSetting('payment_methods') || [];

    // Normalize existing banks so railType ('wallet' vs 'bank') is always strictly defined
    this.banks = this.banks.map((b) => this.normalizeBankRecord(b));
    this.saveBanks();
  }

  inferRailType(bank) {
    if (!bank) return 'bank';
    if (bank.railType === 'wallet' || bank.railType === 'bank') {
      return bank.railType;
    }
    const haystack = `${bank.id || ''} ${bank.logoType || ''} ${bank.name || ''}`.toLowerCase();
    const isWallet = WALLET_IDENTIFIERS.some((kw) => haystack.includes(kw));
    return isWallet ? 'wallet' : 'bank';
  }

  normalizeBankRecord(bank) {
    const railType = this.inferRailType(bank);
    const isWallet = railType === 'wallet';
    const category = isWallet ? 'MOBILE WALLET' : 'BANK TRANSFER';
    return {
      ...bank,
      railType,
      category,
      recommended: bank.recommended !== undefined ? Boolean(bank.recommended) : bank.category === 'RECOMMENDED',
      accountFormatHint:
        bank.accountFormatHint || (isWallet ? '09XXXXXXXX' : 'Bank Account (8-18 digits)'),
      depositAmharicLabel:
        bank.depositAmharicLabel ||
        (isWallet
          ? `የእርስዎ ${bank.name} ስልክ ቁጥር (Your ${bank.name} Phone)`
          : `የእርስዎ ${bank.name} ሂሳብ ቁጥር (Your ${bank.name} Account No.)`),
      withdrawalAmharicLabel:
        bank.withdrawalAmharicLabel ||
        (isWallet
          ? `የእርስዎ ${bank.name} ስልክ ቁጥር (Your ${bank.name} Phone)`
          : `የእርስዎ ${bank.name} ሂሳብ ቁጥር (Your ${bank.name} Account No.)`),
    };
  }

  // Validate customer or agent account format cleanly according to railType
  validateAccountForRail(railType, accountNumber, methodName = '') {
    const clean = String(accountNumber || '').trim().replace(/\s+/g, '');
    if (!clean) {
      return {
        valid: false,
        error:
          railType === 'wallet'
            ? `እባክዎ የእርስዎን ${methodName || 'ሞባይል ዋሌት'} ስልክ ቁጥር ያስገቡ (Phone number is required)`
            : `እባክዎ የእርስዎን ${methodName || 'ባንክ'} ሂሳብ ቁጥር ያስገቡ (Bank account number is required)`,
      };
    }

    if (railType === 'wallet') {
      const ethPhoneRegex = /^(?:\+?251|0)?[79]\d{8}$/;
      if (!ethPhoneRegex.test(clean)) {
        return {
          valid: false,
          error: `ለ${methodName || 'Mobile Wallet'} ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ለምሳሌ 09XXXXXXXX ወይም 07XXXXXXXX)`,
        };
      }
      return { valid: true, normalized: clean };
    }

    // Commercial Bank Account validation (strictly 8-18 digits, reject mobile phone numbers)
    if (/^(?:\+?251|0)[79]\d{8}$/.test(clean)) {
      return {
        valid: false,
        error: `ለ${methodName || 'ባንክ'} የስልክ ቁጥር ሳይሆን ትክክለኛ የባንክ ሂሳብ ቁጥር ያስገቡ (Enter a bank account number, not a phone number)`,
      };
    }
    const bankAccRegex = /^\d{8,18}$/;
    if (!bankAccRegex.test(clean)) {
      return {
        valid: false,
        error: `ለ${methodName || 'ባንክ'} ትክክለኛ የባንክ ሂሳብ ቁጥር ያስገቡ (ከ8 እስከ 18 አሃዝ / 8-18 digits)`,
      };
    }
    return { valid: true, normalized: clean };
  }

  saveBanks() {
    try {
      database.setSetting('payment_methods', this.banks);
    } catch (e) {
      console.error('Failed to save payment methods to database:', e);
    }
  }

  // Get all active banks for public player UI (Deposit)
  getPublicBanks() {
    return this.banks.filter((b) => b.enabled && b.allowDeposit !== false);
  }

  // Get all active banks for public player UI (Withdrawal)
  getPublicWithdrawalBanks() {
    return this.banks.filter((b) => b.enabled && b.allowWithdrawal !== false);
  }

  // Get all banks for admin settings
  getAllBanks() {
    return this.banks;
  }

  // Admin updates bank details
  updateBank(bankId, data) {
    const idx = this.banks.findIndex((b) => b.id === bankId);
    if (idx === -1) return { success: false, error: 'Bank not found' };
    const bank = this.banks[idx];
    if (!isValidLogoData(data.logoUrl)) {
      return { success: false, error: 'Logo must be a PNG, JPG, or WebP image smaller than 1 MB.' };
    }

    if (data.name !== undefined) bank.name = data.name;
    if (data.amharicName !== undefined) bank.amharicName = data.amharicName;
    if (data.railType === 'wallet' || data.railType === 'bank') bank.railType = data.railType;
    if (data.recommended !== undefined) bank.recommended = Boolean(data.recommended);
    if (data.accountNumber !== undefined) bank.accountNumber = String(data.accountNumber).trim();
    if (data.recipientName !== undefined) bank.recipientName = data.recipientName;
    if (data.agentTelegram !== undefined) bank.agentTelegram = String(data.agentTelegram).replace('@', '').trim();
    if (data.minAmount !== undefined) bank.minAmount = parseInt(data.minAmount) || 25;
    if (data.maxAmount !== undefined) bank.maxAmount = parseInt(data.maxAmount) || 50000;
    if (data.badge !== undefined) bank.badge = data.badge;
    if (data.bonusBadge !== undefined) bank.badge = data.bonusBadge;
    if (data.enabled !== undefined) bank.enabled = Boolean(data.enabled);
    if (data.category !== undefined) bank.category = data.category;
    if (data.allowDeposit !== undefined) bank.allowDeposit = Boolean(data.allowDeposit);
    if (data.allowWithdrawal !== undefined) bank.allowWithdrawal = Boolean(data.allowWithdrawal);
    if (data.minWithdrawal !== undefined) bank.minWithdrawal = parseInt(data.minWithdrawal) || 50;
    if (data.maxWithdrawal !== undefined) bank.maxWithdrawal = parseInt(data.maxWithdrawal) || 50000;
    if (data.withdrawalAgentTelegram !== undefined) {
      bank.withdrawalAgentTelegram = String(data.withdrawalAgentTelegram).replace('@', '').trim();
    }
    if (data.withdrawalAmharicLabel !== undefined) {
      bank.withdrawalAmharicLabel = data.withdrawalAmharicLabel;
    }
    if (data.depositAmharicLabel !== undefined) {
      bank.depositAmharicLabel = data.depositAmharicLabel;
    }
    if (data.accountFormatHint !== undefined) {
      bank.accountFormatHint = data.accountFormatHint;
    }
    if (data.logoUrl !== undefined) bank.logoUrl = data.logoUrl;

    this.banks[idx] = this.normalizeBankRecord(bank);
    this.saveBanks();
    return { success: true, bank: this.banks[idx] };
  }

  // Admin adds a new bank or wallet gateway
  addBank(data) {
    const name = String(data.name || '').trim();
    if (!name) return { success: false, error: 'Payment method name is required.' };
    if (!isValidLogoData(data.logoUrl)) {
      return { success: false, error: 'Logo must be a PNG, JPG, or WebP image smaller than 1 MB.' };
    }
    const id = (data.name || 'bank').toLowerCase().replace(/[^a-z0-9]/g, '_') + '_' + Date.now();
    const railType =
      data.railType === 'wallet' || data.railType === 'bank'
        ? data.railType
        : this.inferRailType(data);
    const isWallet = railType === 'wallet';

    const newBank = this.normalizeBankRecord({
      id,
      name,
      amharicName: data.amharicName || '',
      railType,
      category: isWallet ? 'MOBILE WALLET' : 'BANK TRANSFER',
      recommended: Boolean(data.recommended),
      accountNumber: String(data.accountNumber || '').trim(),
      recipientName: data.recipientName,
      agentTelegram: String(data.agentTelegram || '').replace('@', '').trim(),
      minAmount: parseInt(data.minAmount) || 50,
      maxAmount: parseInt(data.maxAmount) || 50000,
      badge: data.badge || data.bonusBadge || '',
      enabled: true,
      allowDeposit: data.allowDeposit !== false,
      allowWithdrawal: data.allowWithdrawal !== false,
      minWithdrawal: parseInt(data.minWithdrawal) || 50,
      maxWithdrawal: parseInt(data.maxWithdrawal) || 50000,
      withdrawalAgentTelegram: String(data.withdrawalAgentTelegram || '').replace('@', '').trim(),
      withdrawalAmharicLabel:
        data.withdrawalAmharicLabel ||
        (isWallet ? `የእርስዎ ${data.name} ስልክ ቁጥር` : `የእርስዎ ${data.name} የባንክ ሂሳብ ቁጥር`),
      logoType: data.logoType || (isWallet ? 'wallet' : 'bank'),
      logoUrl: data.logoUrl || '',
      videoUrl: data.videoUrl || '',
    });
    this.banks.push(newBank);
    this.saveBanks();
    return { success: true, bank: newBank };
  }

  // Toggle bank active/inactive
  toggleBank(bankId) {
    const bank = this.banks.find((b) => b.id === bankId);
    if (!bank) return { success: false, error: 'Bank not found' };
    bank.enabled = !bank.enabled;
    this.saveBanks();
    return { success: true, bank };
  }

  deleteBank(bankId) {
    const index = this.banks.findIndex((bank) => bank.id === bankId);
    if (index < 0) return { success: false, error: 'Payment method not found' };
    const [bank] = this.banks.splice(index, 1);
    this.saveBanks();
    return { success: true, bank };
  }
}

module.exports = BankService;
