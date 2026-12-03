import { useCallback, useEffect, useRef, useState } from 'react';
import { useProject } from '../state/ProjectContext.jsx';
import { SILENT_BANDS, createLiveAudioBands } from '../lib/liveAudioBands.js';

function sameBands(a, b) {
  return a.bass === b.bass && a.mid === b.mid && a.hi === b.hi && a.energy === b.energy;
}

/**
 * Lets Studio previews hear the room through this computer's microphone.
 * While listening, ProjectContext's audioBands follow the sound; on stop,
 * refusal or unmount they go back to silence.
 *
 * Returns { listening, error, toggle, start, stop }. `error` is one plain
 * sentence when the microphone was refused or could not start, else ''.
 */
export default function useLiveAudioBands() {
  const { setAudioBands } = useProject() || {};
  const setBandsRef = useRef(setAudioBands);
  setBandsRef.current = setAudioBands;
  const engineRef = useRef(null);
  const lastRef = useRef(SILENT_BANDS);
  const mountedRef = useRef(true);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');

  const publish = useCallback(bands => {
    // 30 Hz of identical values would re-render every consumer for nothing.
    if (sameBands(lastRef.current, bands)) return;
    lastRef.current = bands;
    setBandsRef.current?.(bands);
  }, []);

  const stop = useCallback(() => {
    engineRef.current?.stop();
    engineRef.current = null;
    publish({ ...SILENT_BANDS });
    if (mountedRef.current) setListening(false);
  }, [publish]);

  const start = useCallback(async () => {
    if (engineRef.current) return;
    setError('');
    const engine = createLiveAudioBands({
      getUserMedia: constraints => navigator.mediaDevices.getUserMedia(constraints),
      AudioContextCtor: globalThis.AudioContext || globalThis.webkitAudioContext,
      onBands: publish,
    });
    engineRef.current = engine;
    setListening(true);
    const result = await engine.start();
    if (engineRef.current !== engine) return;
    if (!result.ok) {
      engineRef.current = null;
      publish({ ...SILENT_BANDS });
      if (mountedRef.current) {
        setListening(false);
        setError(result.message || '');
      }
    }
  }, [publish]);

  const toggle = useCallback(() => {
    if (engineRef.current) stop();
    else void start();
  }, [start, stop]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      engineRef.current?.stop();
      engineRef.current = null;
      if (!sameBands(lastRef.current, SILENT_BANDS)) {
        lastRef.current = { ...SILENT_BANDS };
        setBandsRef.current?.({ ...SILENT_BANDS });
      }
    };
  }, []);

  return { listening, error, toggle, start, stop };
}
