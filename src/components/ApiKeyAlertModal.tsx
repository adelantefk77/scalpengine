import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, KeyRound, RefreshCw, Terminal, X } from 'lucide-react';
import { useBot } from '../engine/botContext';

type ApiKeyIssueKind = 'EXPIRED' | 'INVALID' | 'PERMISSION_IP';

interface ApiKeyIssue {
  kind: ApiKeyIssueKind;
  title: string;
  subtitle: string;
  explanation: string;
  rawError: string;
}

function detectApiKeyIssue(rawError: string | null | undefined): ApiKeyIssue | null {
  if (!rawError) return null;
  const err = rawError.trim();
  if (!err) return null;

  if (/\b33004\b|api key has expired|key.*expired/i.test(err)) {
    return {
      kind: 'EXPIRED',
      title: 'Klucz API Bybit wygasł',
      subtitle: 'Bot 24/7 nie może wysyłać zleceń ani pobierać salda',
      explanation:
        'Bybit automatycznie unieważnia klucze API bez przypisanego adresu IP po 90 dniach. Wygeneruj nowy klucz API w panelu Bybit i zaktualizuj zmienne środowiskowe na serwerze, aby wznowić handel.',
      rawError: err,
    };
  }

  if (/\b10003\b|\b10004\b|invalid api|invalid sign|api key is invalid/i.test(err)) {
    return {
      kind: 'INVALID',
      title: 'Nieprawidłowy klucz lub sekret API Bybit',
      subtitle: 'Odrzucono autoryzację konta na giełdzie Bybit',
      explanation:
        'Giełda odrzuciła podpis lub identyfikator klucza API. Sprawdź, czy klucz i sekret w zmiennych środowiskowych serwera są poprawne oraz czy nie zostały usunięte w panelu Bybit.',
      rawError: err,
    };
  }

  if (/\b10005\b|\b10010\b|permission denied|unmatched ip|ip.*not/i.test(err)) {
    return {
      kind: 'PERMISSION_IP',
      title: 'Brak uprawnień lub blokada IP klucza Bybit',
      subtitle: 'Klucz API nie pozwala na odczyt/handel z tego serwera',
      explanation:
        'Sprawdź w ustawieniach klucza na Bybit, czy ma włączone uprawnienia Unified Trading (Contract/Trade) oraz czy lista dozwolonych adresów IP nie blokuje serwera aplikacji.',
      rawError: err,
    };
  }

  return null;
}

export const ApiKeyAlertBannerAndModal: React.FC = () => {
  const {
    executionMode,
    privateStatus,
    privateAccount,
    refreshPrivateAccount,
    setExecutionMode,
    setActiveRoute,
  } = useBot();

  const issue = useMemo(() => {
    if (executionMode !== 'exchange') return null;
    return detectApiKeyIssue(privateAccount.error);
  }, [executionMode, privateAccount.error]);

  const issueSignature = issue ? `${privateStatus.env}:${issue.kind}:${issue.rawError}` : null;
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // Reset dismissal whenever the error clears or changes to a new environment/error
  useEffect(() => {
    if (!issueSignature) {
      setDismissedSignature(null);
    }
  }, [issueSignature]);

  if (!issue || !issueSignature) return null;

  const isMainnet = privateStatus.env === 'mainnet';
  const envLabel = isMainnet ? 'BYBIT REAL LIVE (Mainnet)' : `BYBIT ${privateStatus.env.toUpperCase()}`;
  const activeKeyMask = isMainnet
    ? privateStatus.accounts?.mainnet?.keyMask ?? privateStatus.keyMask
    : privateStatus.accounts?.demo?.keyMask ?? privateStatus.keyMask;
  const envVarsSnippet = isMainnet
    ? `BYBIT_LIVE_API_KEY="NOWY_KLUCZ_REAL"\nBYBIT_LIVE_API_SECRET="NOWY_SEKRET_REAL"`
    : `BYBIT_API_KEY="NOWY_KLUCZ_DEMO"\nBYBIT_API_SECRET="NOWY_SEKRET_DEMO"`;

  const modalOpen = dismissedSignature !== issueSignature;

  const handleRecheck = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await refreshPrivateAccount();
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      {/* Persistent top warning bar so user always sees the expired/broken key even after closing the modal */}
      <div className="mb-3 rounded-xl bg-error-container/30 border border-error/50 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-start sm:items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-error/20 text-error flex items-center justify-center shrink-0 mt-0.5 sm:mt-0">
            <KeyRound className="w-4 h-4" />
          </div>
          <div className="flex flex-col min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-display text-xs font-bold text-error uppercase tracking-wide">
                {issue.title} ({envLabel})
              </span>
              {activeKeyMask && (
                <code className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-surface-container-lowest text-on-surface-variant">
                  {activeKeyMask}
                </code>
              )}
            </div>
            <span className="text-[11px] text-on-surface/90 truncate">
              {issue.rawError} — zaktualizuj klucz API, aby bot wznowił handel.
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={checking}
            onClick={() => void handleRecheck()}
            className="px-2.5 py-1.5 rounded-lg bg-surface-container-high hover:bg-surface-container-highest text-on-surface font-mono text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3 h-3 ${checking ? 'animate-spin text-primary' : 'text-tertiary'}`} />
            <span>{checking ? 'Sprawdzanie...' : 'Sprawdź ponownie'}</span>
          </button>
          <button
            type="button"
            onClick={() => setDismissedSignature(null)}
            className="px-2.5 py-1.5 rounded-lg bg-error text-on-error hover:bg-error/90 font-mono text-[10px] font-bold uppercase tracking-wider transition-colors whitespace-nowrap"
          >
            Instrukcja wymiany
          </button>
        </div>
      </div>

      {/* Auto-opening Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-[60] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface-container border border-error/50 rounded-xl max-w-lg w-full p-6 shadow-2xl flex flex-col gap-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-lg bg-error-container/40 text-error flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="font-display text-lg font-bold text-on-surface leading-tight">
                    {issue.title}
                  </h3>
                  <p className="font-mono text-[11px] text-error mt-0.5">{envLabel}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDismissedSignature(issueSignature)}
                className="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors"
                aria-label="Zamknij okno"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-lg bg-error-container/20 border border-error/30 font-mono text-xs text-error break-words">
              {issue.rawError}
              {activeKeyMask && (
                <div className="text-[11px] text-on-surface-variant mt-1">
                  Aktywny klucz: <strong className="text-on-surface">{activeKeyMask}</strong>
                </div>
              )}
            </div>

            <p className="text-sm text-on-surface-variant leading-relaxed">{issue.explanation}</p>

            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-[10px] uppercase tracking-wider text-on-surface-variant">
                Zmienne środowiskowe do podmiany (bez uprawnienia Withdraw / Wypłaty):
              </span>
              <pre className="p-3 rounded-lg bg-surface-container-lowest border border-white/10 font-mono text-[11px] text-tertiary overflow-x-auto">
                {envVarsSnippet}
              </pre>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/5">
              <button
                type="button"
                onClick={() => {
                  void setExecutionMode('paper');
                  setDismissedSignature(issueSignature);
                }}
                className="px-3 py-2 rounded-lg bg-surface-container-low hover:bg-surface-container-high text-on-surface-variant hover:text-on-surface font-mono text-[11px] font-semibold transition-colors"
              >
                Przełącz tymczasowo na PAPER
              </button>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setActiveRoute('api-i-system');
                    setDismissedSignature(issueSignature);
                  }}
                  className="px-3 py-2 rounded-lg bg-surface-container-high hover:bg-surface-container-highest text-on-surface text-xs font-semibold flex items-center gap-1.5 transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-primary" />
                  <span>API i System</span>
                </button>
                <button
                  type="button"
                  disabled={checking}
                  onClick={() => void handleRecheck()}
                  className="px-4 py-2 rounded-lg bg-primary-container hover:bg-primary text-on-primary-container font-mono text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
                  <span>{checking ? 'Sprawdzanie...' : 'Sprawdź klucz'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
