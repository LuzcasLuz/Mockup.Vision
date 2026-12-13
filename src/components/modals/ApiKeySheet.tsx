import { Icon } from '../Icons';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { PillButton, TextField } from '../ui/Controls';
import { forgetAiConsent, requestAiConsent, useAiConsent } from '../../store/useAiConsent';
import { useAppStore } from '../../store/useAppStore';
import { allowUnverifiedVertexKey, forgetGeminiAccess, testGeminiApiKey } from '../../engine/gemini/client';
import { buildSceneMiniPalette } from '../../engine/paletteUtils';
import { useTrayLayout } from '../../hooks/useIsMobile';
import { useMatchCut } from '../motionConfig';

export const API_SHEET_HEIGHT = 'var(--ui-panel-sheet-height)';

export const ApiKeySheet: React.FC = () => {
  const isMobile = useTrayLayout();
  const cut = useMatchCut();
  const decide = useAiConsent(s => s.decide);
  const heading = useRef<HTMLHeadingElement>(null);
  const { apiModalOpen, setApiModalOpen, apiKey, setApiKey, setErrorMessage, stage, scene } = useAppStore();
  const [draft, setDraft] = useState(apiKey);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'verified' | 'error' | 'vertex'>('idle');
  const [errorText, setErrorText] = useState<string | null>(null);
  const studioMini = stage === 'studio' && scene ? buildSceneMiniPalette(scene.palette) : null;

  // The field starts below the viewport. Native autofocus scrolls the whole
  // rail to reveal it before the first frame of the opening animation.
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!decide) {
      if (apiModalOpen && !isMobile) input.current?.focus({ preventScroll: true });
      return;
    }
    heading.current?.focus({ preventScroll: true });
    if (isMobile) return;
    const root = document.getElementById('root')!;
    root.inert = true;
    return () => { root.inert = false; };
  }, [apiModalOpen, isMobile, decide]);

  const session = useRef(0);
  useEffect(() => {
    if (!apiModalOpen) { setDraft(''); return; }
    setDraft(useAppStore.getState().apiKey);
    setPhase('idle');
    setErrorText(null);
    // Ignore validation results from a tray that has since been dismissed.
    return () => { session.current++; };
  }, [apiModalOpen]);

  useEffect(() => {
    if (!apiModalOpen || phase !== 'verified') return;
    const timer = window.setTimeout(() => setApiModalOpen(false), 620);
    return () => window.clearTimeout(timer);
  }, [phase, apiModalOpen, setApiModalOpen]);

  const removeKey = () => {
    setErrorMessage(null);
    forgetGeminiAccess();
    forgetAiConsent();
    setApiKey('');
    setApiModalOpen(false);
  };

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || phase === 'checking' || phase === 'verified') return;
    const current = session.current;
    if (!await requestAiConsent() || current !== session.current) return;
    setPhase('checking');
    setErrorText(null);
    const res = await testGeminiApiKey(trimmed);
    if (current !== session.current) return;

    if (res.ok) {
      setErrorMessage(null);
      setApiKey(trimmed);
      setPhase('verified');
    } else if (trimmed.startsWith('AQ.') && res.kind !== 'network') {
      // Vertex Express keys can work even when AI Studio denies model metadata.
      setPhase('vertex');
      setErrorText(res.kind === 'model'
        ? 'Key accepted. Nano Banana 3 access is unconfirmed. Only continue with a Vertex Express key.'
        : 'Model access unverified. Only continue with a Vertex Express key.');
    } else {
      setPhase('error');
      setErrorText(res.message);
    }
  };

  const busy = phase === 'checking' || phase === 'verified';
  const remove = apiKey && (!draft.trim() || draft.trim() === apiKey) && phase === 'idle';
  return (
    <ResponsivePanel open={apiModalOpen || !!decide}
      onDismiss={() => decide ? decide(false) : setApiModalOpen(false)}
      label={decide ? 'Before using Gemini' : 'Google AI Studio Key'}
      trayClassName="api-key-tray" palette={studioMini ?? undefined}
      desktop={decide ? {
        portal: true,
        backdrop: 'fixed inset-0 z-[98] bg-black/35',
        className: 'fixed inset-0 m-auto z-[99] h-fit max-h-[90dvh] overflow-y-auto w-[var(--ui-panel-wide-width)] flex flex-col gap-[var(--ui-space-5)]',
      } : {
        presentation: 'sheet',
        style: { minHeight: API_SHEET_HEIGHT, maxHeight: '100%' },
        backdrop: 'absolute inset-0 z-40 bg-black/25',
        className: 'absolute inset-x-0 bottom-0 z-50 overflow-y-auto flex flex-col justify-between gap-[var(--ui-space-3)] select-none',
      }}>
      {decide ? <>
        <h2 className="font-display ui-type-wordmark outline-none" ref={heading} tabIndex={-1} data-tray-focus>
          Before using<br />Gemini
        </h2>
        <div className="flex flex-col gap-[var(--ui-space-2)] ui-type-body">
          <p>Your key is saved in this browser. Google verifies it and receives text or images you send to Gemini. Charges may apply.</p>
          <p>Only send content you can share. Avoid private information.</p>
          <a href="/privacy.html#terms" target="_blank" rel="noreferrer"
            className="consent-link ui-type-caption">Terms &amp; privacy <Icon name="external" size="compact" /></a>
        </div>
        <div className="grid grid-cols-2 gap-[var(--ui-space-2)]">
          <PillButton onClick={() => decide(false)}>Cancel</PillButton>
          <PillButton primary onClick={() => decide(true)}>I agree</PillButton>
        </div>
      </> : <>
        <div className="flex flex-wrap items-start justify-between gap-[var(--ui-space-2)]">
          <h2 className="font-display ui-type-wordmark">Gemini<br />API key</h2>
          <div className="flex items-center">
            <a href="/privacy.html" target="_blank" rel="noreferrer" aria-label="Privacy, terms and source"
              title="Privacy, terms and source" className="btn-tactile ui-pill" data-size="icon"><Icon name="info" size="inline" /></a>
            <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noreferrer"
              className="ui-pill btn-tactile" data-size="compact">Get key <Icon name="external" size="compact" /></a>
          </div>
        </div>
        {errorText && <p id="key-feedback" role="alert" className="ui-type-caption break-words">{errorText}</p>}
        <form className="api-key-entry flex items-center gap-[var(--ui-space-2)]"
          onSubmit={e => { e.preventDefault(); if (!remove) void handleSend(); }}>
          <TextField
            aria-label="Google API key"
            aria-describedby={errorText ? 'key-feedback' : undefined}
            aria-invalid={phase === 'error'}
            autoComplete="off" type="password" autoCapitalize="none" autoCorrect="off"
            spellCheck={false} enterKeyHint="send" value={draft}
            onFocus={e => e.target.select()}
            onChange={e => {
              setDraft(e.target.value);
              setPhase('idle');
              setErrorText(null);
            }}
            placeholder="Paste your key" ref={input} data-tray-focus disabled={busy}
            className="api-key-input"
          />
          {remove ? <PillButton onClick={removeKey}>Remove</PillButton> :
            phase === 'verified' ? (
              <motion.div {...cut.label} className="api-key-action"
                role="status" aria-label="Verified">
                <Icon name="check" size="display" className="ui-check-draw" />
              </motion.div>
            ) : (
              <button className="api-key-action btn-tactile" type="submit" disabled={busy || !draft.trim()} aria-busy={busy}
                aria-label={busy ? 'Checking key' : 'Check and save key'}>
                <Icon name={busy ? 'loading' : 'forward'} size="display" />
              </button>
            )}
        </form>
        {phase === 'vertex' && (
          <PillButton size="compact" onClick={() => {
            const key = draft.trim();
            allowUnverifiedVertexKey(key);
            setErrorMessage(null);
            setApiKey(key);
            setApiModalOpen(false);
          }}>Use unverified Vertex key</PillButton>
        )}
      </>}
    </ResponsivePanel>
  );
};
