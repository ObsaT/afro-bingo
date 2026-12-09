import React, { useState, useEffect } from 'react';
import { io } from 'socket.io-client';
import { parseEthiopianSms } from '../../utils/smsParser';
import {
  X,
  Copy,
  Check,
  Upload,
  AlertTriangle,
  Play,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  MessageCircle,
  CheckCircle2,
  Users,
  Power,
  Radio,
  ShieldCheck,
  Sparkles,
  FileText,
} from 'lucide-react';

export default function BankDepositModal({
  user,
  supportSettings,
  onClose,
  onSuccess,
}) {
  const [banks, setBanks] = useState([]);
  const [agents, setAgents] = useState([]);
  const [selectedBank, setSelectedBank] = useState(null);
  const [selectedAgent, setSelectedAgent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [copiedField, setCopiedField] = useState('');
  const [showSupport, setShowSupport] = useState(false);

  // Form State
  const [amount, setAmount] = useState('50');
  const [senderRailType, setSenderRailType] = useState('');
  const [senderProvider, setSenderProvider] = useState('');
  const [senderAccount, setSenderAccount] = useState('');
  const [senderName, setSenderName] = useState('');
  const [receiptRef, setReceiptRef] = useState('');
  const [rawSmsText, setRawSmsText] = useState('');
  const [smsDetected, setSmsDetected] = useState(null);
  const [showSmsPasteBox, setShowSmsPasteBox] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [errors, setErrors] = useState({});

  const playerId = user?.id || '';
  const getAgentPaymentAccount = (agent, bank) => agent?.paymentAccounts?.[bank?.id];

  // Fetch Public Banks and Public Agents
  useEffect(() => {
    fetch('/api/banks/public')
      .then((r) => r.json())
      .then((data) => {
        if (data.banks) {
          setBanks(data.banks);
        }
      })
      .catch(() => {});

    fetch('/api/agents/public')
      .then((r) => r.json())
      .then((data) => {
        if (data.agents) {
          setAgents(data.agents);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));

    // Listen to real-time agent availability changes via Socket.IO
    const socket = io('/', { transports: ['websocket', 'polling'] });
    socket.on('agent_availability_changed', (updated) => {
      setAgents((prev) =>
        prev.map((a) =>
          a.id === updated.agentId
            ? { ...a, isAvailable: updated.isAvailable, availableNote: updated.availableNote }
            : a
        )
      );
      setSelectedAgent((prev) => {
        if (prev && prev.id === updated.agentId) {
          return {
            ...prev,
            isAvailable: updated.isAvailable,
            availableNote: updated.availableNote,
          };
        }
        return prev;
      });
    });

    socket.on('agents_updated', () => {
      fetch('/api/agents/public')
        .then((r) => r.json())
        .then((data) => {
          if (data.agents) setAgents(data.agents);
        })
        .catch(() => {});
    });

    return () => {
      socket.disconnect();
    };
  }, []);

  const copyToClipboard = (text, fieldName) => {
    if (!text) return;
    navigator.clipboard?.writeText(String(text));
    setCopiedField(fieldName);
    setTimeout(() => setCopiedField(''), 2000);
  };

  const handleOpenBankModal = (bank) => {
    setSelectedBank(bank);
    setAmount(String(bank.minAmount || 50));
    setSenderRailType('');
    setSenderProvider('');
    setSenderAccount('');
    setSenderName('');
    setReceiptRef('');
    setRawSmsText('');
    setSmsDetected(null);
    setShowSmsPasteBox(false);
    setFeedback(null);
    setErrors({});

    // Only offer agents with an account configured for this exact payment method.
    const onlineAgents = agents.filter((a) => {
      const account = getAgentPaymentAccount(a, bank);
      return a.isAvailable !== false && account?.enabled !== false && Boolean(account?.accountNumber);
    });
    let bestAgent = onlineAgents.find(
      (a) =>
        a.telegramUsername?.toLowerCase() === bank.agentTelegram?.toLowerCase() || a.id === bank.agentId
    );
    if (!bestAgent) {
      bestAgent = onlineAgents[0];
    }
    setSelectedAgent(bestAgent || null);
  };

  // Smart SMS Handler: extracts Reference Code, Amount, and Phone Number from message
  const handleSmsInput = (inputVal) => {
    setRawSmsText(inputVal);
    const parsed = parseEthiopianSms(inputVal);

    if (parsed.referenceCode) {
      setReceiptRef(parsed.referenceCode);
      setSmsDetected(parsed);
      if (parsed.amount) {
        setAmount(String(parsed.amount));
      }
      if (parsed.senderPhone && !senderAccount) {
        setSenderAccount(parsed.senderPhone);
        setSenderRailType('wallet');
        if (parsed.provider !== 'generic') setSenderProvider(parsed.provider === 'cbe' ? 'CBE Birr' : 'Telebirr');
      }
      if (errors.receiptRef) {
        setErrors((prev) => ({ ...prev, receiptRef: '' }));
      }
    } else {
      setReceiptRef(inputVal);
      setSmsDetected(null);
    }
  };

  // Validation function
  const validateForm = () => {
    const errs = {};
    const min = selectedBank?.minAmount || 25;
    const max = selectedBank?.maxAmount || 50000;
    const num = parseFloat(amount);

    // 1. Amount validation
    if (!amount || isNaN(num) || num <= 0) {
      errs.amount = 'እባክዎ ትክክለኛ የተቀማጭ ገንዘብ መጠን ያስገቡ (Please enter a valid amount)';
    } else if (num < min) {
      errs.amount = `ዝቅተኛው ተቀማጭ መጠን ${min.toLocaleString()} ETB ነው (Minimum is ${min.toLocaleString()} ETB)`;
    } else if (num > max) {
      errs.amount = `ከፍተኛው ተቀማጭ መጠን ${max.toLocaleString()} ETB ነው (Maximum is ${max.toLocaleString()} ETB)`;
    }

    // Sender details describe how the player paid; they are independent of the selected receiving method.
    const cleanAccount = senderAccount.trim().replace(/\s+/g, '');
    if (!senderRailType) errs.senderRailType = 'Choose whether you paid from a wallet or bank account.';
    if (!senderProvider.trim()) errs.senderProvider = 'Enter the wallet or bank you paid from.';
    if (!senderName.trim()) errs.senderName = 'Enter the name shown on the sending account.';
    if (!cleanAccount) {
      errs.senderAccount = senderRailType === 'wallet'
        ? 'Enter the sending wallet phone number.'
        : 'Enter the sending bank account number.';
    } else if (senderRailType === 'wallet' && !/^(?:\+?251|0)?[79]\d{8}$/.test(cleanAccount)) {
      errs.senderAccount = 'Enter a valid Ethiopian wallet phone number.';
    } else if (senderRailType === 'bank' && (!/^\d{8,18}$/.test(cleanAccount) || /^(?:\+?251|0)[79]\d{8}$/.test(cleanAccount))) {
      errs.senderAccount = 'Enter an 8–18 digit bank account number, not a phone number.';
    }

    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  // Submit & Behind-the-scenes Telegram dispatch
  const handleConfirm = async () => {
    if (!validateForm()) {
      return;
    }

    if (selectedAgent && selectedAgent.isAvailable === false) {
      alert(
        'ይቅርታ፣ ይህ ወኪል በአሁኑ ሰዓት ክፍት አይደለም (ይህ ወኪል ክፍያ አይቀበልም)። እባክዎ ክፍት የሆነ ሌላ ወኪል ይምረጡ (Selected agent is currently offline).'
      );
      return;
    }

    setSubmitting(true);

    try {
      const res = await fetch('/api/wallet/deposit-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: playerId,
          username: user?.username || 'AfroPlayer',
          amount: parseFloat(amount),
          bankId: selectedBank.id,
          agentId: selectedAgent ? selectedAgent.id : undefined,
          senderRailType,
          senderProvider: senderProvider.trim(),
          senderAccount: senderAccount.trim(),
          senderName: senderName.trim(),
          receiptRef: receiptRef.trim() || `REF-${Math.floor(100000 + Math.random() * 900000)}`,
          rawSms: rawSmsText.trim() || receiptRef.trim(),
        }),
      });
      const data = await res.json();

      if (data.success) {
        setIsSuccess(true);
        if (data.autoApproved) {
          setFeedback({
            type: 'success',
            msg: `⚡ በቅጽበት ተረጋግጧል (Instantly Auto-Approved)! ${data.approvedAmount || amount} ETB ወዲያውኑ ወደ አካውንትዎ ገብቷል!`,
          });
        } else {
          setFeedback({
            type: 'success',
            msg: `✅ ጥያቄዎ በተሳካ ሁኔታ ተልኳል (Sent successfully)! ወደ ወኪል ቴሌግራም እየሄደ ነው...`,
          });
        }

        // Behind the scenes: open Agent's Telegram with prefilled message
        setTimeout(() => {
          if (data.telegramUrl && !data.autoApproved) {
            window.open(data.telegramUrl, '_blank');
          }
          if (onSuccess) onSuccess();
        }, 1200);
      } else {
        if (data.error && data.error.includes('ጥቅም ላይ ውሏል')) {
          setErrors((prev) => ({ ...prev, receiptRef: data.error }));
        }
        alert(data.error || 'Failed to submit deposit');
      }
    } catch (err) {
      alert('Network error while processing deposit');
    } finally {
      setSubmitting(false);
    }
  };

  // Group banks by category
  const recommendedBanks = banks.filter((b) => b.category === 'RECOMMENDED');
  const transferBanks = banks.filter((b) => b.category !== 'RECOMMENDED');

  return (
    <div className="flex-1 flex flex-col bg-[#eef2f5] text-gray-800 overflow-y-auto select-none relative pb-10">
      {/* Top Header matching Screenshot 1 */}
      <div className="bg-[#1f242d] text-white px-4 py-3 flex items-center justify-between sticky top-0 z-30 shadow-md">
        <div className="flex items-center gap-3">
          <button
            onClick={onClose}
            className="p-1 hover:bg-white/10 rounded-lg transition text-gray-300 hover:text-white"
          >
            ←
          </button>
          <h1 className="text-base font-black tracking-wide uppercase">Deposit</h1>
        </div>
        <div className="text-xs text-gray-400 font-mono">Nam Afro Bingo</div>
      </div>

      <div className="p-3 flex flex-col gap-3 max-w-md mx-auto w-full">
        {/* Account Info & Balance Card matching Screenshot 1 */}
        <div className="bg-white p-3 rounded-xl border border-gray-200 shadow-sm flex items-center justify-between">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-500 font-bold uppercase tracking-wider">Account:</span>
              <span className="text-sm font-black font-mono text-gray-900">{playerId}</span>
            </div>
            <div className="text-[11px] text-gray-600 font-medium mt-1 flex items-center gap-2">
              <span>Main: <b className="text-emerald-700 font-mono font-bold">{Number(user?.mainWallet || 0).toFixed(2)} ETB</b></span>
              <span>•</span>
              <span>Play: <b className="text-amber-700 font-mono font-bold">{Number(user?.playWallet || 0).toFixed(2)} ETB</b></span>
            </div>
          </div>

          <button
            onClick={() => copyToClipboard(String(playerId), 'accountId')}
            className="flex items-center gap-1 px-2.5 py-1.5 bg-gray-100 hover:bg-gray-200 rounded-lg text-xs font-bold text-gray-700 transition active:scale-95"
            title="Copy Account ID"
          >
            {copiedField === 'accountId' ? (
              <Check className="w-3.5 h-3.5 text-green-600" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-gray-600" />
            )}
            <span>{copiedField === 'accountId' ? 'Copied!' : 'Copy ID'}</span>
          </button>
        </div>

        {/* Types of payment systems pill */}
        <div className="flex items-center justify-between">
          <span className="inline-block px-3 py-1 bg-[#2e5b3c] text-white text-[11px] font-bold rounded">
            Types of payment systems
          </span>

          <div className="flex items-center gap-1.5 text-[10px] font-bold">
            <span className="text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200">
              🟢 {agents.filter((a) => a.isAvailable !== false).length} Active Cashiers Online
            </span>
          </div>
        </div>

        {!loading && banks.length === 0 && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
            No deposit methods are configured yet. Please check back after the admin adds a bank or wallet.
          </div>
        )}

        {/* Support Box matching Screenshot 1 */}
        <div className="bg-[#e9ecef] rounded-xl border border-gray-300 overflow-hidden shadow-sm">
          <button
            onClick={() => setShowSupport(!showSupport)}
            className="w-full px-3 py-2.5 flex items-center justify-between text-left font-bold text-xs text-gray-800"
          >
            <div className="flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-[#1f242d] text-white flex items-center justify-center text-xs font-bold">
                !
              </span>
              <span>ድጋፍ ማግኘት (Get Support)</span>
            </div>
            {showSupport ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {showSupport && (
            <div className="px-3 pb-3 pt-1 text-[11px] text-gray-700 leading-relaxed border-t border-gray-300">
              <p className="mb-2">
                Team cash በመጠቀም ከኛጋ ይስሩ:: ለተጠቃሚዎች ገንዘብ ዲፖዚት እና ዊዝድራው በማድረግ ኮሚሽን ያግኙ ::
              </p>
              {(supportSettings?.phone || supportSettings?.telegramUsername || supportSettings?.supportGroup) ? (
                <div className="flex flex-col gap-1 font-mono text-[10px]">
                  {supportSettings.phone && <div>Phone: <span className="text-blue-600 font-bold">{supportSettings.phone}</span></div>}
                  {supportSettings.telegramUsername && <div>Telegram: <span className="text-blue-600 font-bold">@{String(supportSettings.telegramUsername).replace(/^@/, '')}</span></div>}
                  {supportSettings.supportGroup && <div>Support group: <span className="text-blue-600 font-bold break-all">{supportSettings.supportGroup}</span></div>}
                </div>
              ) : <div className="text-[10px] text-gray-500">Support contact details are not configured.</div>}
            </div>
          )}
        </div>

        {/* Section: RECOMMENDED */}
        <div>
          <div className="text-[11px] font-extrabold tracking-wider text-[#2e5b3c] uppercase mb-2">
            Recommended
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            {recommendedBanks.map((b) => (
              <div
                key={b.id}
                onClick={() => handleOpenBankModal(b)}
                className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm hover:shadow-md cursor-pointer transition active:scale-95 flex flex-col justify-between relative group"
              >
                {b.badge && (
                  <span className="absolute top-1 right-1 bg-red-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded shadow">
                    {b.badge}
                  </span>
                )}

                {/* Logo Area */}
                <div className="h-16 flex items-center justify-center p-2 bg-gray-50/50">
                  {b.logoUrl ? (
                    <img src={b.logoUrl} alt={`${b.name} logo`} className="max-h-full max-w-full object-contain" />
                  ) : <>
                  {b.logoType === 'telebirr' && (
                    <div className="flex items-center gap-1">
                      <span className="text-2xl font-black text-[#008bd2]">telebirr</span>
                    </div>
                  )}
                  {b.logoType === 'cbe_birr' && (
                    <div className="flex items-center gap-1">
                      <span className="text-xl font-black text-[#821f57] tracking-tight">CBE Birr</span>
                    </div>
                  )}
                  {b.logoType === 'awash' && (
                    <div className="flex items-center gap-1">
                      <span className="text-sm font-black text-orange-600">AwashBank</span>
                    </div>
                  )}
                  {b.logoType === 'abyssinia' && (
                    <div className="flex items-center gap-1">
                      <span className="text-xs font-black text-amber-700">Bank of Abyssinia</span>
                    </div>
                  )}
                  {b.logoType !== 'telebirr' &&
                    b.logoType !== 'cbe_birr' &&
                    b.logoType !== 'awash' &&
                    b.logoType !== 'abyssinia' && (
                      <span className="text-sm font-black text-gray-800">{b.name}</span>
                    )}
                  </>}
                </div>

                {/* Bottom title banner */}
                <div className="bg-[#4a5568] group-hover:bg-[#394251] text-white py-1.5 px-2 text-center text-xs font-bold transition">
                  {b.name}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Section: BANK TRANSFER */}
        {transferBanks.length > 0 && (
          <div className="mt-1">
            <div className="text-[11px] font-extrabold tracking-wider text-[#2e5b3c] uppercase mb-2">
              Bank Transfer
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              {transferBanks.map((b) => (
                <div
                  key={b.id}
                  onClick={() => handleOpenBankModal(b)}
                  className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-sm hover:shadow-md cursor-pointer transition active:scale-95 flex flex-col justify-between group"
                >
                  <div className="h-16 flex items-center justify-center p-2 bg-gray-50/50">
                    <span className="text-sm font-black text-gray-800">{b.name}</span>
                  </div>
                  <div className="bg-[#4a5568] group-hover:bg-[#394251] text-white py-1.5 px-2 text-center text-xs font-bold transition">
                    {b.name}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ================= MODAL POPUP MATCHING SCREENSHOTS 2, 3, 4 ================= */}
      {selectedBank && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/75 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-sm bg-white rounded-3xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]">
            {/* Modal Top Bar */}
            <div className="p-3 flex items-center justify-between border-b border-gray-100">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-black text-gray-900">{selectedBank.name}</span>
              </div>
              <button
                onClick={() => setSelectedBank(null)}
                className="p-1 hover:bg-gray-100 rounded-full text-gray-400 hover:text-gray-700 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Scrollable Modal Content */}
            <div className="p-4 overflow-y-auto flex flex-col gap-3 text-xs text-gray-800">
              {/* Provider Logo Header */}
              <div className="flex justify-center py-1">
                {selectedBank.logoUrl ? (
                  <img src={selectedBank.logoUrl} alt={`${selectedBank.name} logo`} className="h-12 max-w-40 object-contain" />
                ) : <>
                {selectedBank.logoType === 'telebirr' && (
                  <span className="text-3xl font-black text-[#008bd2]">telebirr</span>
                )}
                {selectedBank.logoType === 'cbe_birr' && (
                  <span className="text-2xl font-black text-[#821f57]">CBE Birr</span>
                )}
                {selectedBank.logoType === 'awash' && (
                  <span className="text-lg font-black text-orange-600">Awash Bank</span>
                )}
                {selectedBank.logoType === 'abyssinia' && (
                  <span className="text-sm font-black text-amber-700">Bank of Abyssinia</span>
                )}
                {selectedBank.logoType !== 'telebirr' &&
                  selectedBank.logoType !== 'cbe_birr' &&
                  selectedBank.logoType !== 'awash' &&
                  selectedBank.logoType !== 'abyssinia' && (
                    <span className="text-base font-black text-gray-900">{selectedBank.name}</span>
                  )}
                </>}
              </div>

              {/* Green Warning Banner matching Screenshot 2 */}
              <div className="bg-[#2e7d32] text-white p-3 rounded-xl text-[11px] leading-relaxed font-semibold shadow-sm">
                Send funds from any bank or wallet to the selected agent’s receiving details below. Then report the source account you paid from.
              </div>

              {/* Official Cashier Agent Selection & Availability */}
              <div className="bg-gray-50 p-3 rounded-2xl border border-gray-200 flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <Users className="w-4 h-4 text-gray-700" />
                    <span className="text-[11px] font-black text-gray-800 uppercase tracking-wide">
                      ክፍያ የሚቀበለው ወኪል (Cashier Agent):
                    </span>
                  </div>
                  {selectedAgent && (
                    <span
                      className={`text-[9px] px-2 py-0.5 rounded-full font-black uppercase flex items-center gap-1 ${
                        selectedAgent.isAvailable !== false
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                          : 'bg-rose-100 text-rose-800 border border-rose-300 animate-pulse'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          selectedAgent.isAvailable !== false ? 'bg-emerald-600' : 'bg-rose-600'
                        }`}
                      />
                      <span>{selectedAgent.isAvailable !== false ? '🟢 ክፍት ነው' : '🔴 ተዘግቷል'}</span>
                    </span>
                  )}
                </div>

                {/* Available Online Cashier Agents Selector (Offline agents are strictly hidden) */}
                {(() => {
                  const onlineAgents = agents.filter((ag) => {
                    const account = getAgentPaymentAccount(ag, selectedBank);
                    return ag.isAvailable !== false && account?.enabled !== false && Boolean(account?.accountNumber);
                  });
                  if (onlineAgents.length === 0) {
                    return (
                      <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-amber-900 text-xs font-bold flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        <div>
                          <div>በአሁኑ ሰዓት ምንም ክፍት ወኪል የለም (No Cashier Online)!</div>
                          <div className="text-[10px] font-normal text-amber-800 mt-0.5">
                            እባክዎ ወኪሎች ክፍት እስኪሆኑ ድረስ ጥቂት ቆይተው እንደገና ይሞክሩ።
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div className="flex flex-col gap-1.5 max-h-36 overflow-y-auto pr-0.5">
                      {onlineAgents.map((ag) => {
                        const isSelected = selectedAgent?.id === ag.id;
                        return (
                          <button
                            key={ag.id}
                            type="button"
                            onClick={() => setSelectedAgent(ag)}
                            className={`p-2 rounded-xl text-left border transition flex items-center justify-between ${
                              isSelected
                                ? 'bg-emerald-50 border-emerald-500 ring-2 ring-emerald-400 shadow-sm'
                                : 'bg-white border-gray-200 hover:border-emerald-300 hover:bg-emerald-50/40'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-bold text-xs text-gray-900 truncate">{ag.name}</span>
                                <span className="text-[9px] font-extrabold px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800">
                                  🟢 ክፍት ነው
                                </span>
                              </div>
                              <div className="text-[10px] text-gray-500 font-mono mt-0.5">
                                {ag.phone} • {getAgentPaymentAccount(ag, selectedBank)?.recipientName || ag.name}
                              </div>
                            </div>

                            <div className="text-right shrink-0 ml-2">
                              <span
                                className={`text-[10px] font-bold ${
                                  isSelected ? 'text-emerald-700' : 'text-gray-400'
                                }`}
                              >
                                {isSelected ? '✓ Selected' : 'Choose'}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>

              {/* Recipient Account Number for selected agent and payment method */}
              {(() => {
                const selectedAccount = getAgentPaymentAccount(selectedAgent, selectedBank);
                return <>
              <div className="flex items-center justify-between bg-gray-50 p-2.5 rounded-xl border border-gray-200">
                <div>
                  <div className="text-[10px] text-gray-500 font-bold">
                    {selectedAgent?.name || selectedBank.name} ሂሳብ ቁጥር (Account):
                  </div>
                  <div className="text-sm font-black font-mono text-gray-900 mt-0.5">
                    {selectedAccount?.accountNumber || 'Choose an available agent'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    copyToClipboard(
                      selectedAccount?.accountNumber || '',
                      'accNumber'
                    )
                  }
                  className="p-1.5 bg-green-50 hover:bg-green-100 text-green-700 rounded-lg transition active:scale-95 flex items-center gap-1 font-bold text-[11px]"
                >
                  {copiedField === 'accNumber' ? (
                    <Check className="w-4 h-4 text-green-600" />
                  ) : (
                    <Copy className="w-4 h-4" />
                  )}
                  <span>{copiedField === 'accNumber' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>

              {/* Recipient Name with Copy */}
              <div className="flex items-center justify-between bg-gray-50 p-2.5 rounded-xl border border-gray-200">
                <div>
                  <div className="text-[10px] text-gray-500 font-bold">የተቀባይ ስም (Recipient Name):</div>
                  <div className="text-xs font-black text-gray-900 mt-0.5">
                    {selectedAccount?.recipientName || selectedAgent?.name || '—'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    copyToClipboard(
                      selectedAccount?.recipientName || selectedAgent?.name || '',
                      'recName'
                    )
                  }
                  className="p-1.5 bg-green-50 hover:bg-green-100 text-green-700 rounded-lg transition active:scale-95 flex items-center gap-1 font-bold text-[11px]"
                >
                  {copiedField === 'recName' ? (
                    <Check className="w-4 h-4 text-green-600" />
                  ) : (
                    <Copy className="w-4 h-4" />
                  )}
                  <span>{copiedField === 'recName' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
                </>;
              })()}

              {/* NO AVAILABLE AGENT WARNING */}
              {(!selectedAgent || selectedAgent.isAvailable === false) && (
                <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-amber-900 text-xs font-bold animate-fade-in flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <div>ይቅርታ፣ በአሁኑ ሰዓት ክፍት ወኪል የለም!</div>
                    <div className="text-[11px] font-normal text-amber-800 mt-0.5">
                      ክፍያ ለመፈፀም ወኪሎች ክፍት እስኪሆኑ ድረስ ጥቂት ቆይተው እንደገና ይሞክሩ (All agents are currently offline)።
                    </div>
                  </div>
                </div>
              )}

              {/* Amount Field + Pills */}
              <div>
                <div className="flex items-center justify-between text-[11px] font-bold text-gray-600 mb-1">
                  <span>Amount (Min {selectedBank.minAmount}.00 ETB / Max {selectedBank.maxAmount.toLocaleString()}.00 ETB):</span>
                </div>
                <input
                  type="number"
                  min={selectedBank.minAmount}
                  max={selectedBank.maxAmount}
                  value={amount}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    if (errors.amount) setErrors((prev) => ({ ...prev, amount: '' }));
                  }}
                  className={`w-full px-3 py-2 border rounded-xl font-bold text-sm text-gray-900 focus:outline-none transition ${
                    errors.amount
                      ? 'border-red-500 bg-red-50/20 ring-1 ring-red-400'
                      : 'border-gray-300 focus:border-green-600'
                  }`}
                />
                {errors.amount && (
                  <div className="text-[11px] text-red-600 font-semibold mt-1 flex items-center gap-1 animate-fade-in">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{errors.amount}</span>
                  </div>
                )}

                {/* Quick Selection Pills */}
                <div className="grid grid-cols-5 gap-1.5 mt-2">
                  {['300', '500', '1000', '3000', '5000'].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => {
                        setAmount(amt);
                        if (errors.amount) setErrors((prev) => ({ ...prev, amount: '' }));
                      }}
                      className={`py-1 text-center font-bold text-xs rounded-lg border transition ${
                        amount === amt
                          ? 'bg-green-700 text-white border-green-700 shadow-sm'
                          : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      {parseInt(amt).toLocaleString()}
                    </button>
                  ))}
                </div>
              </div>

              {/* Player Phone / Account Number */}
              <div>
                <div className="flex items-center justify-between text-[11px] font-bold text-gray-600 mb-1">
                  <label>How did you send the payment?</label>
                </div>
                <select value={senderRailType} onChange={(e) => { setSenderRailType(e.target.value); setSenderProvider(''); setSenderAccount(''); setErrors((prev) => ({ ...prev, senderRailType: '', senderProvider: '', senderAccount: '' })); }} className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs text-gray-900 focus:border-green-600">
                  <option value="">Choose source type</option>
                  <option value="wallet">Mobile wallet (Telebirr, CBE Birr, etc.)</option>
                  <option value="bank">Bank transfer</option>
                </select>
                {errors.senderRailType && (
                  <div className="text-[11px] text-red-600 font-semibold mt-1 flex items-center gap-1 animate-fade-in">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{errors.senderRailType}</span>
                  </div>
                )}
                {senderRailType && <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
                  <div>
                    <label className="text-[10px] font-bold text-gray-600">Wallet or bank name</label>
                    <input type="text" maxLength={80} placeholder={senderRailType === 'wallet' ? 'e.g. Telebirr or CBE Birr' : 'e.g. Commercial Bank of Ethiopia'} value={senderProvider} onChange={(e) => { setSenderProvider(e.target.value); if (errors.senderProvider) setErrors((prev) => ({ ...prev, senderProvider: '' })); }} className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs text-gray-900" />
                    {errors.senderProvider && <div className="text-[11px] text-red-600 mt-1">{errors.senderProvider}</div>}
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-gray-600">Sending account number</label>
                    <input type="text" inputMode="numeric" autoComplete="off" maxLength={senderRailType === 'wallet' ? 13 : 18} placeholder={senderRailType === 'wallet' ? '09XXXXXXXX' : '8–18 digit bank account'} value={senderAccount} onChange={(e) => { setSenderAccount(e.target.value); if (errors.senderAccount) setErrors((prev) => ({ ...prev, senderAccount: '' })); }} className="w-full px-3 py-2 border border-gray-300 rounded-xl font-mono text-xs text-gray-900" />
                    {errors.senderAccount && <div className="text-[11px] text-red-600 mt-1">{errors.senderAccount}</div>}
                  </div>
                  <div className="sm:col-span-2">
                    <label className="text-[10px] font-bold text-gray-600">Account holder name</label>
                    <input type="text" autoComplete="name" maxLength={100} placeholder="Name shown on the sending account" value={senderName} onChange={(e) => { setSenderName(e.target.value); if (errors.senderName) setErrors((prev) => ({ ...prev, senderName: '' })); }} className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs text-gray-900" />
                    {errors.senderName && <div className="text-[11px] text-red-600 mt-1">{errors.senderName}</div>}
                  </div>
                </div>}
              </div>

              {/* Receipt Reference Code & Smart SMS Auto-Extraction */}
              <div className="bg-emerald-50/50 p-2.5 rounded-xl border border-emerald-200/80">
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-bold text-gray-800 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                    <span>የትራንዛክሽን መለያ ኮድ (Transaction Ref Code / SMS):</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowSmsPasteBox(!showSmsPasteBox)}
                    className="text-[10px] font-bold text-emerald-700 hover:text-emerald-800 underline flex items-center gap-1"
                  >
                    <FileText className="w-3 h-3" />
                    <span>{showSmsPasteBox ? 'Hide SMS Box' : 'ሙሉ መልእክት ለጥፍ (Paste SMS)'}</span>
                  </button>
                </div>

                {/* Optional Full SMS Paste Box */}
                {showSmsPasteBox && (
                  <div className="mb-2 animate-fade-in">
                    <textarea
                      rows={3}
                      placeholder="ከቴሌብር ወይም ከኢትዮጵያ ንግድ ባንክ (CBE) የደረሶትን አጭር መልእክት (SMS) ሙሉውን እዚህ ይለጥፉ... (Paste your complete Telebirr or CBE Birr SMS here)"
                      value={rawSmsText}
                      onChange={(e) => handleSmsInput(e.target.value)}
                      className="w-full p-2 text-xs border border-emerald-300 rounded-lg bg-white font-mono text-gray-800 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                    />
                    <div className="text-[10px] text-emerald-700 flex items-center gap-1 mt-0.5">
                      <Sparkles className="w-3 h-3 shrink-0" />
                      <span>ሲለጥፉ ኮዱና መጠኑ ራሱ በቀጥታ ይወጣል (Code & amount will be auto-extracted)</span>
                    </div>
                  </div>
                )}

                <div className="relative">
                  <input
                    type="text"
                    placeholder="e.g. TB241116091234 or FT24312ABCDE (ወይም ሙሉውን SMS እዚህ ይለጥፉ)"
                    value={receiptRef}
                    onChange={(e) => handleSmsInput(e.target.value)}
                    className={`w-full px-3 py-2 border rounded-xl font-mono text-xs text-gray-900 focus:outline-none uppercase transition ${
                      errors.receiptRef
                        ? 'border-red-500 bg-red-50/20 ring-1 ring-red-400'
                        : smsDetected
                        ? 'border-emerald-500 bg-emerald-50/30 ring-1 ring-emerald-400'
                        : 'border-gray-300 focus:border-green-600'
                    }`}
                  />
                  {smsDetected && (
                    <span className="absolute right-2 top-2 bg-emerald-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded shadow">
                      ✓ Auto-Detected
                    </span>
                  )}
                </div>

                {/* Auto-Extracted Details Pill */}
                {smsDetected && (
                  <div className="mt-2 p-2 bg-white rounded-lg border border-emerald-300 text-[11px] text-gray-800 shadow-sm flex flex-col gap-1 animate-fade-in">
                    <div className="flex items-center justify-between font-bold text-emerald-800">
                      <span className="flex items-center gap-1">
                        <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                        <span>ትራንዛክሽን ተለይቷል ({smsDetected.provider?.toUpperCase()})</span>
                      </span>
                      <span className="font-mono text-xs bg-emerald-100 text-emerald-900 px-1.5 py-0.5 rounded">
                        {smsDetected.referenceCode}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-gray-600 pt-1 border-t border-gray-100">
                      <span>የተገኘ መጠን: <b className="text-gray-900 font-mono">{smsDetected.amount ? `${smsDetected.amount} ETB` : '--'}</b></span>
                      {smsDetected.senderPhone && (
                        <span>ላኪ ስልክ: <b className="text-gray-900 font-mono">{smsDetected.senderPhone}</b></span>
                      )}
                    </div>
                  </div>
                )}

                {errors.receiptRef && (
                  <div className="text-[11px] text-red-600 font-semibold mt-1 flex items-center gap-1 animate-fade-in">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{errors.receiptRef}</span>
                  </div>
                )}
              </div>

              {/* Red Warning Text matching Screenshot 2 */}
              <div className="text-[10px] text-[#d32f2f] leading-relaxed font-semibold">
                ተቀማጭ ገንዘቡ ከተጠቀሰው የመክፈያ ዘዴ ጋር ባልተያያዘ ሌሎች የክፍያ ዘዴዎች በኩል የተፈፀመ ከሆነ፤ ገንዘቡ ሊመለስ ይችላል። እባክዎ ምንም አይነት አስተያየት አይፃፉ
              </div>

              {feedback && (
                <div className="p-3 bg-green-100 border border-green-300 rounded-xl text-green-800 text-xs font-bold animate-fade-in flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{feedback.msg}</span>
                </div>
              )}
            </div>

            {/* Bottom CONFIRM button matching Screenshot 4 */}
            <div className="p-3 bg-gray-50 border-t border-gray-200">
              {!selectedAgent || selectedAgent.isAvailable === false ? (
                <button
                  type="button"
                  disabled={true}
                  className="w-full py-3 bg-gray-400 text-gray-100 text-xs font-black rounded-xl shadow cursor-not-allowed flex items-center justify-center gap-2 uppercase tracking-wide opacity-80"
                >
                  <Power className="w-4 h-4 text-gray-200" />
                  <span>በአሁኑ ሰዓት ክፍት ወኪል የለም (No Available Agent)</span>
                </button>
              ) : (
                <button
                  onClick={handleConfirm}
                  disabled={submitting || isSuccess}
                  className={`w-full py-3 text-white text-sm font-black rounded-xl shadow-lg transition active:scale-95 uppercase tracking-wider flex items-center justify-center gap-2 ${
                    isSuccess ? 'bg-[#10b981]' : 'bg-[#2e7d32] hover:bg-[#256628]'
                  }`}
                >
                  {submitting ? (
                    <span>⏳ በመላክ ላይ... (Sending...)</span>
                  ) : isSuccess ? (
                    <span>✅ በተሳካ ሁኔታ ተልኳል (Sent Successfully)!</span>
                  ) : (
                    <span>CONFIRM DEPOSIT (ተቀማጩን ላክ)</span>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
