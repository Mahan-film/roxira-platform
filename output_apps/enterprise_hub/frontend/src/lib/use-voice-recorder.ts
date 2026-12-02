"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { pickRecorderMimeType, voiceFileName } from "./finance-assistant-ui";

export type VoiceRecorderError = "unsupported" | "denied" | "failed";

interface Options {
  /** Recording stops by itself after this many seconds. */
  maxSeconds: number;
  /** Called with the finished recording as a File. */
  onComplete: (file: File) => void;
  onError: (error: VoiceRecorderError) => void;
}

/** MediaRecorder wrapper for the mic button: one recording at a time, hard time cap, mic released on stop. */
export function useVoiceRecorder({ maxSeconds, onComplete, onError }: Options) {
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cancelledRef = useRef(false);
  const callbacks = useRef({ onComplete, onError });
  useEffect(() => {
    callbacks.current = { onComplete, onError };
  });

  const supported =
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia;

  const release = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
    setRecording(false);
    setSeconds(0);
  }, []);

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
  }, []);

  const start = useCallback(async () => {
    if (recorderRef.current) return;
    if (!supported) {
      callbacks.current.onError("unsupported");
      return;
    }
    const mime = pickRecorderMimeType((candidate) => MediaRecorder.isTypeSupported(candidate));
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      callbacks.current.onError("denied");
      return;
    }
    try {
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      cancelledRef.current = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        const type = recorder.mimeType || mime || "audio/webm";
        const cancelled = cancelledRef.current;
        release();
        if (cancelled || chunks.length === 0) return;
        callbacks.current.onComplete(new File(chunks, voiceFileName(type), { type }));
      };
      recorder.onerror = () => {
        cancelledRef.current = true;
        release();
        callbacks.current.onError("failed");
      };
      streamRef.current = stream;
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
      setSeconds(0);
      let elapsed = 0;
      timerRef.current = setInterval(() => {
        elapsed += 1;
        setSeconds(elapsed);
        if (elapsed >= maxSeconds) stop();
      }, 1000);
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      callbacks.current.onError("failed");
    }
  }, [maxSeconds, release, stop, supported]);

  // Leaving the page discards a running recording and releases the microphone.
  useEffect(
    () => () => {
      cancelledRef.current = true;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== "inactive") recorder.stop();
      else release();
    },
    [release],
  );

  return { supported, recording, seconds, start, stop };
}
