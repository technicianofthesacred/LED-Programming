import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  CARD_HOST_CHANGED_EVENT,
  CARD_CONNECTION_MISS_LIMIT,
  connectCardStatus,
  discoverCardStatus,
  readStoredCardHost,
  reduceCardConnectionState,
} from '../lib/cardConnection.js';
import { readPersistedCardIdentity } from '../lib/cardIdentity.js';
import { getCardLinkState, isCardLinkUserDisconnected, subscribeCardLink } from '../lib/cardLink.js';
import { lanProbesHeld } from '../lib/usbInspection.js';

export function useCardStatus({
  enabled: allowDirect = true,
  intervalMs = 5000,
  reconnectIntervalMs = 2500,
  timeoutMs = 12000,
  missLimit = CARD_CONNECTION_MISS_LIMIT,
} = {}) {
  const paused = useSyncExternalStore(subscribeCardLink, isCardLinkUserDisconnected, () => false);
  const enabled = allowDirect && !paused;
  const requestGeneration = useRef(0);
  const connectFlight = useRef(0);
  const contextKey = () => `${getCardLinkState().disconnectGeneration}:${readStoredCardHost()}:${readPersistedCardIdentity()?.id || ''}`;
  const [state, setState] = useState({
    checking: Boolean(enabled),
    connected: false,
    reconnecting: Boolean(enabled),
    host: readStoredCardHost(),
    status: null,
    detectedStatus: null,
    reason: '',
    allowAdopt: false,
    error: null,
    checkedAt: 0,
    missCount: 0,
    lastConnectedAt: 0,
  });

  const refresh = useCallback(async () => {
    if (!enabled || isCardLinkUserDisconnected()) return { connected: false, host: readStoredCardHost(), error: new Error('direct card access disabled') };
    if (lanProbesHeld()) return { connected: false, host: readStoredCardHost(), error: new Error('LAN probes held') };
    setState(prev => ({ ...prev, checking: true, error: null }));
    const generation = ++requestGeneration.current;
    const context = contextKey();
    const result = await discoverCardStatus({
      preferredHost: readStoredCardHost(),
      expectedCard: readPersistedCardIdentity(),
      timeoutMs,
      persist: false,
    });
    if (generation !== requestGeneration.current || context !== contextKey()) return { ...result, superseded: true };
    setState(prev => reduceCardConnectionState(prev, { ...result, allowAdopt: false }, { now: Date.now(), missLimit }));
    return result;
  }, [enabled, missLimit, timeoutMs]);

  const connect = useCallback(async (preferredHost = '') => {
    if (!allowDirect || isCardLinkUserDisconnected()) return { connected: false, host: readStoredCardHost(), error: new Error('direct card access disabled') };
    setState(prev => ({ ...prev, checking: true, reconnecting: true, error: null }));
    const generation = ++requestGeneration.current;
    const context = contextKey();
    const disconnectGeneration = getCardLinkState().disconnectGeneration;
    connectFlight.current = generation;
    try {
      const result = await connectCardStatus({
        preferredHost: preferredHost || readStoredCardHost(),
        expectedCard: readPersistedCardIdentity(),
        timeoutMs: Math.max(timeoutMs, 12000),
        isCurrent: () => generation === requestGeneration.current && context === contextKey(),
      });
      if (result.superseded) return result;
      if (connectFlight.current !== generation || getCardLinkState().disconnectGeneration !== disconnectGeneration) {
        return { ...result, superseded: true };
      }
      setState(prev => reduceCardConnectionState(prev, { ...result, allowAdopt: false }, { now: Date.now(), missLimit }));
      return result;
    } finally {
      if (connectFlight.current === generation) connectFlight.current = 0;
    }
  }, [allowDirect, missLimit, timeoutMs]);

  useEffect(() => {
    if (!enabled) {
      setState(prev => ({
        ...prev,
        checking: false,
        connected: false,
        reconnecting: false,
        error: null,
      }));
      return undefined;
    }
    let active = true;
    let timer = null;
    let latestState = state;
    let running = false;

    const guardedRefresh = async () => {
      if (!active || running || connectFlight.current || lanProbesHeld() || isCardLinkUserDisconnected()) return;
      running = true;
      try {
        const generation = ++requestGeneration.current;
        const context = contextKey();
        const result = await discoverCardStatus({
          preferredHost: readStoredCardHost(),
          expectedCard: readPersistedCardIdentity(),
          timeoutMs,
          persist: false,
        });
        if (!active || generation !== requestGeneration.current || context !== contextKey()) return;
        setState(prev => {
          const next = reduceCardConnectionState(prev, { ...result, allowAdopt: false }, { now: Date.now(), missLimit });
          latestState = next;
          return next;
        });
      } finally {
        running = false;
      }
    };
    const schedule = (delayMs) => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await guardedRefresh();
        if (!active) return;
        const nextDelay = latestState.connected && !latestState.reconnecting
          ? intervalMs
          : reconnectIntervalMs;
        schedule(document.visibilityState === 'hidden' ? Math.max(nextDelay, 15000) : nextDelay);
      }, delayMs);
    };
    const reconnectNow = () => {
      setState(prev => ({ ...prev, checking: true, reconnecting: true, error: null }));
      guardedRefresh();
    };

    reconnectNow();
    schedule(reconnectIntervalMs);
    const onHostChange = () => { requestGeneration.current += 1; reconnectNow(); };
    const onOnline = () => reconnectNow();
    const onVisible = () => {
      if (document.visibilityState === 'visible') reconnectNow();
    };
    window.addEventListener?.(CARD_HOST_CHANGED_EVENT, onHostChange);
    window.addEventListener?.('online', onOnline);
    document.addEventListener?.('visibilitychange', onVisible);
    return () => {
      active = false;
      requestGeneration.current += 1;
      clearTimeout(timer);
      window.removeEventListener?.(CARD_HOST_CHANGED_EVENT, onHostChange);
      window.removeEventListener?.('online', onOnline);
      document.removeEventListener?.('visibilitychange', onVisible);
    };
  }, [enabled, intervalMs, missLimit, reconnectIntervalMs, timeoutMs]);

  return {
    ...state,
    ...(paused ? { connected: false, checking: false, reconnecting: false, status: null, detectedStatus: null } : {}),
    refresh, connect,
  };
}
