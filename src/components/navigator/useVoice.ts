/**
 * Voice for the Navigator assistant: dictation into the composer, read-aloud, and a hands-free conversation mode
 * with interruption ("barge-in"). Uses the browser's speech recognition and speech synthesis by default; when
 * VITE_NAVIGATOR_SERVER_TTS is "true" it asks /api/v2/navigator-speech for a natural voice and falls back to the
 * browser voice if that fails. The microphone is only opened after the parent presses a button.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "../../utils/api";
import { speakableChunks, toSpeechText } from "../../../shared/navigator-ai/speech-text";

type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((e: any) => void) | null; onerror: ((e: any) => void) | null; onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
};

function recognitionCtor(): (new () => Recognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

export interface UseVoiceOptions {
  lang?: string;
  /** Hands-free mode: called with each finished utterance. */
  onUtterance?: (text: string) => void;
  /** Hands-free mode: the parent started talking while the assistant was speaking. */
  onInterrupt?: () => void;
}

const SILENCE_MS = 1_100;

export function useVoice(options: UseVoiceOptions = {}) {
  const lang = options.lang ?? "en-CA";
  const supported = { recognition: Boolean(recognitionCtor()), synthesis: typeof window !== "undefined" && "speechSynthesis" in window };
  const [state, setState] = useState<VoiceState>("idle");
  const [live, setLive] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(false);

  const recRef = useRef<Recognition | null>(null);
  const liveRef = useRef(false);
  const speakingRef = useRef(false);
  const mutedRef = useRef(false);
  const queueRef = useRef<string[]>([]);
  const bufferRef = useRef("");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const silenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const utteranceRef = useRef("");
  const optsRef = useRef(options);
  optsRef.current = options;
  mutedRef.current = muted;

  const voice = useCallback(() => {
    if (!supported.synthesis) return null;
    const voices = window.speechSynthesis.getVoices();
    return voices.find((v) => v.lang === lang) ?? voices.find((v) => v.lang.startsWith("en")) ?? null;
  }, [lang, supported.synthesis]);

  const playNext = useCallback(async () => {
    if (speakingRef.current) return;
    const next = queueRef.current.shift();
    if (!next) {
      if (liveRef.current) setState("listening");
      else setState("idle");
      return;
    }
    speakingRef.current = true;
    setState("speaking");
    const done = () => { speakingRef.current = false; void playNext(); };
    if (import.meta.env.VITE_NAVIGATOR_SERVER_TTS === "true") {
      try {
        const res = await apiFetch("/api/v2/navigator-speech", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: next }) });
        if (res.ok && speakingRef.current) {
          const url = URL.createObjectURL(await res.blob());
          const audio = new Audio(url);
          audio.playbackRate = rate;
          audioRef.current = audio;
          audio.onended = () => { URL.revokeObjectURL(url); done(); };
          audio.onerror = () => { URL.revokeObjectURL(url); done(); };
          await audio.play();
          return;
        }
      } catch { /* fall back to the browser voice */ }
    }
    if (!supported.synthesis || !speakingRef.current) { done(); return; }
    const u = new SpeechSynthesisUtterance(next);
    u.lang = lang;
    u.rate = rate;
    const v = voice();
    if (v) u.voice = v;
    u.onend = done;
    u.onerror = done;
    window.speechSynthesis.speak(u);
  }, [lang, rate, supported.synthesis, voice]);

  const enqueue = useCallback((chunks: string[]) => {
    if (mutedRef.current) return;
    const spoken = chunks.map(toSpeechText).filter(Boolean);
    if (!spoken.length) return;
    queueRef.current.push(...spoken);
    void playNext();
  }, [playNext]);

  const stopSpeaking = useCallback(() => {
    queueRef.current = [];
    bufferRef.current = "";
    speakingRef.current = false;
    if (supported.synthesis) window.speechSynthesis.cancel();
    if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; }
    setState(liveRef.current ? "listening" : "idle");
  }, [supported.synthesis]);

  /** Read a whole answer aloud. */
  const speak = useCallback((text: string) => {
    stopSpeaking();
    enqueue(speakableChunks(text, true).chunks);
  }, [enqueue, stopSpeaking]);

  /** Feed streaming text; complete sentences are spoken as soon as they arrive. */
  const speakStream = useCallback((delta: string, final = false) => {
    bufferRef.current += delta;
    const { chunks, rest } = speakableChunks(bufferRef.current, final);
    bufferRef.current = rest;
    enqueue(chunks);
  }, [enqueue]);

  const resetStream = useCallback(() => { bufferRef.current = ""; }, []);

  const stopRecognition = useCallback(() => {
    if (silenceTimer.current) clearTimeout(silenceTimer.current);
    const rec = recRef.current;
    recRef.current = null;
    if (rec) { rec.onend = null; try { rec.abort(); } catch { /* already stopped */ } }
  }, []);

  const startRecognition = useCallback((mode: "dictate" | "live", onFinal: (text: string) => void) => {
    const Ctor = recognitionCtor();
    if (!Ctor) { setError("Voice input is not available in this browser. You can type instead."); return false; }
    stopRecognition();
    const rec = new Ctor();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e: any) => {
      let finalText = "";
      let interimText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript; else interimText += r[0].transcript;
      }
      const heard = (finalText + interimText).trim();
      // Barge-in: two or more words while the assistant is talking stops it.
      if (mode === "live" && speakingRef.current && heard.split(/\s+/).length >= 2) {
        stopSpeaking();
        optsRef.current.onInterrupt?.();
      }
      setInterim(interimText);
      if (finalText) {
        if (mode === "dictate") onFinal(finalText.trim());
        else utteranceRef.current = (utteranceRef.current + " " + finalText).trim();
      }
      if (mode === "live") {
        if (silenceTimer.current) clearTimeout(silenceTimer.current);
        silenceTimer.current = setTimeout(() => {
          const said = (utteranceRef.current + " " + (interimText || "")).trim();
          utteranceRef.current = "";
          setInterim("");
          if (said && !speakingRef.current) { setState("thinking"); onFinal(said); }
        }, SILENCE_MS);
      }
    };
    rec.onerror = (e: any) => {
      if (e?.error === "not-allowed" || e?.error === "service-not-allowed") {
        setError("Microphone permission was blocked. Allow the microphone in your browser settings, or type instead.");
        liveRef.current = false; setLive(false); setDictating(false); setState("idle");
      } else if (e?.error === "no-speech" || e?.error === "aborted") {
        /* keep going */
      } else {
        setError("Voice input stopped unexpectedly. Press the microphone to try again.");
      }
    };
    rec.onend = () => {
      // Browsers end recognition after a pause; keep listening while a voice mode is on.
      if (recRef.current === rec && (liveRef.current || mode === "dictate")) {
        try { rec.start(); } catch { setDictating(false); }
      }
    };
    recRef.current = rec;
    try { rec.start(); } catch { setError("Voice input could not start."); return false; }
    setError(null);
    return true;
  }, [lang, stopRecognition, stopSpeaking]);

  const startDictation = useCallback((onText: (text: string) => void) => {
    if (startRecognition("dictate", onText)) setDictating(true);
  }, [startRecognition]);

  const stopDictation = useCallback(() => { stopRecognition(); setDictating(false); setInterim(""); }, [stopRecognition]);

  const startLive = useCallback(() => {
    liveRef.current = true;
    if (startRecognition("live", (t) => optsRef.current.onUtterance?.(t))) { setLive(true); setState("listening"); }
    else liveRef.current = false;
  }, [startRecognition]);

  const endLive = useCallback(() => {
    liveRef.current = false;
    setLive(false);
    stopRecognition();
    stopSpeaking();
    setInterim("");
    setState("idle");
  }, [stopRecognition, stopSpeaking]);

  const markThinking = useCallback(() => setState("thinking"), []);

  useEffect(() => () => { liveRef.current = false; stopRecognition(); if (supported.synthesis) window.speechSynthesis.cancel(); }, [stopRecognition, supported.synthesis]);

  return {
    supported, state, live, dictating, interim, error, rate, muted,
    setRate, setMuted, clearError: () => setError(null),
    speak, speakStream, resetStream, stopSpeaking, startDictation, stopDictation, startLive, endLive, markThinking,
  };
}
