// src/components/LiveCamera.jsx
// Live photo capture via getUserMedia — deliberately no file-picker fallback,
// since this photo is what the gym entry gate compares faces against.
import React, { useEffect, useRef, useState } from 'react';
import { useLang } from '../i18n/LangContext';
import { publicService } from '../services/publicService';

const MAX_WIDTH = 960;      // plenty for face matching, keeps uploads ~150–300 KB
const JPEG_QUALITY = 0.9;

const PREFERRED = { video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false };
const BASIC = { video: true, audio: false };

// Same limits as the backend (apps/core/photo_quality.py) so a photo that passes here passes there.
const DARK = 45;
const BRIGHT = 225;
const FLAT = 18;
const BLUR_MIN = 90;

/** Text key of what's wrong with the frame on `canvas`, or null when it's clear enough. */
function photoProblem(canvas) {
  if (Math.min(canvas.width, canvas.height) < 240) return 'cam.err.small';
  const scale = Math.min(1, 480 / Math.max(canvas.width, canvas.height));
  const w = Math.max(3, Math.round(canvas.width * scale));
  const h = Math.max(3, Math.round(canvas.height * scale));
  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const ctx = small.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const grey = new Float32Array(w * h);
  let sum = 0;
  for (let i = 0; i < w * h; i += 1) {
    const g = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
    grey[i] = g;
    sum += g;
  }
  const mean = sum / grey.length;
  let sq = 0;
  for (let i = 0; i < grey.length; i += 1) sq += (grey[i] - mean) ** 2;
  const spread = Math.sqrt(sq / grey.length);
  if (mean < DARK) return 'cam.err.dark';
  if (mean > BRIGHT) return 'cam.err.bright';
  if (spread < FLAT) return 'cam.err.flat';
  // Laplacian variance (sharpness), clamped like Pillow's kernel filter with offset 128.
  let n = 0;
  let lsum = 0;
  let lsq = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const v = Math.min(255, Math.max(0, grey[i - w] + grey[i + w] + grey[i - 1] + grey[i + 1] - 4 * grey[i] + 128));
      lsum += v;
      lsq += v * v;
      n += 1;
    }
  }
  const lmean = lsum / n;
  return lsq / n - lmean * lmean < BLUR_MIN ? 'cam.err.blurry' : null;
}

// Server reasons with their own translated text (cam.err.<code>); anything else shows the server's words.
const SERVER_CODES = new Set([
  'no_face', 'many_faces', 'face_small', 'face_cut', 'face_turned', 'face_tilted',
  'face_dark', 'face_bright', 'face_blurry', 'unavailable', 'dark', 'bright', 'flat', 'blurry', 'small', 'not_live',
]);

// Errors are text keys (translated at render); `detail` is the browser's own message.
const cameraError = (e) => {
  if (!window.isSecureContext) return { key: 'cam.err.insecure' };
  if (!navigator.mediaDevices?.getUserMedia) return { key: 'cam.err.unsupported' };
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return { key: 'cam.err.denied' };
    case 'NotFoundError':
    case 'OverconstrainedError':
      return { key: 'cam.err.notFound' };
    case 'NotReadableError':
    case 'AbortError':
      return { key: 'cam.err.busy' };
    default:
      return { key: 'cam.err.generic', detail: e?.message };
  }
};

const LIVENESS_STEPS = ['straight', 'turn1', 'turn2'];
const FRAME_WIDTH = 480;          // frames for the live check (~25 KB each; big enough for steady landmarks)
const FRAME_GAP_MS = 350;
const LIVENESS_LIMIT_MS = 90_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The current video picture as a JPEG blob, `width` px wide (un-mirrored). */
function grab(video, width, quality) {
  const scale = Math.min(1, width / video.videoWidth);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob((blob) => resolve({ blob, canvas }), 'image/jpeg', quality));
}

/**
 * Live photo with a liveness check: before the photo is taken the person looks straight, then
 * turns their head to one side and to the other (the server watches small frames — a printed or
 * on-screen photo can't turn). Only then is the photo taken; registration accepts only that one.
 * @param {function} onCapture  (File | null, livenessToken | null) => void — null when discarded
 */
const LiveCamera = ({ onCapture, invalid = false, serverError = '' }) => {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const mountedRef = useRef(false);
  const tokenRef = useRef(null);       // liveness check id (sent with the photo and the signup)
  const [mode, setMode] = useState('idle'); // idle | starting | live | liveness | checking | captured
  const [stage, setStage] = useState('straight');
  const [hint, setHint] = useState(null);
  const [passed, setPassed] = useState(false);       // the live check passed; only the photo is left
  const [preview, setPreview] = useState('');
  const [verified, setVerified] = useState(false);   // the server found one clear face
  const { t } = useLang();
  const [error, setError] = useState(null);

  const stop = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  };

  // StrictMode mounts → unmounts → mounts in dev. Track liveness so a stream
  // that resolves after unmount is stopped instead of leaking (camera light stays on).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stop();
    };
  }, []);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  // Attach the stream once the <video> element is actually rendered.
  useEffect(() => {
    const video = videoRef.current;
    if (mode !== 'live' || !video || !streamRef.current) return;
    if (video.srcObject !== streamRef.current) video.srcObject = streamRef.current;
    video.play().catch(() => { /* autoplay is muted+inline; ignore benign aborts */ });
  }, [mode]);

  const start = async () => {
    setError(null);
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError(cameraError());
      return;
    }
    setMode('starting');

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(PREFERRED);
    } catch (e) {
      // Some webcams reject the preferred constraints — retry with the plainest request.
      if (e?.name === 'OverconstrainedError' || e?.name === 'NotFoundError') {
        try {
          stream = await navigator.mediaDevices.getUserMedia(BASIC);
        } catch (e2) {
          if (mountedRef.current) { setMode('idle'); setError(cameraError(e2)); }
          return;
        }
      } else {
        if (mountedRef.current) { setMode('idle'); setError(cameraError(e)); }
        return;
      }
    }

    if (!mountedRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    streamRef.current = stream;
    setMode('live');
  };

  // The check failed or expired: back to the start of it, with the reason.
  const fail = (e) => {
    if (!mountedRef.current) return;
    tokenRef.current = null;
    setPassed(false);
    setMode('live');
    setStage('straight');
    setHint(null);
    setError(e?.code && SERVER_CODES.has(e.code) ? { key: `cam.err.${e.code}` }
      : e?.code === 'expired' ? { key: 'cam.live.expired' }
        : e?.status ? { text: e.detail || e.message } : { key: 'cam.err.network' });
  };

  const capture = async () => {
    const video = videoRef.current;
    if (!video?.videoWidth) {
      setError({ key: 'cam.err.starting' });
      return;
    }
    // Stored un-mirrored (true orientation); only the live preview is mirrored.
    const { blob, canvas } = await grab(video, MAX_WIDTH, JPEG_QUALITY);
    const problem = photoProblem(canvas);
    if (problem) {          // keep the camera running so they can try again straight away
      setMode('live');
      setError({ key: problem });
      return;
    }
    if (!blob) { setMode('live'); setError({ key: 'cam.err.capture' }); return; }
    const file = new File([blob], 'live-photo.jpg', { type: 'image/jpeg' });
    // The server looks for exactly one clear, frontal face and registers it with the live check.
    // The camera keeps running meanwhile, so a refused photo can be retaken straight away.
    setError(null);
    setMode('checking');
    try {
      await publicService.checkPhoto(file, tokenRef.current);
    } catch (e) {
      if (!mountedRef.current) return;
      if (e.code === 'expired' || e.code === 'not_live') { fail(e); return; }
      setMode('live');                  // e.g. head still turned: the live check stays passed
      setError(SERVER_CODES.has(e.code) ? { key: `cam.err.${e.code}` }
        : e.status ? { text: e.fields?.photo || e.message } : { key: 'cam.err.network' });
      return;
    }
    if (!mountedRef.current) return;
    stop();
    setVerified(true);
    setPreview(URL.createObjectURL(blob));
    setMode('captured');
    onCapture(file, tokenRef.current);
  };

  /** Look straight → turn one way → turn the other way, then take the photo. */
  const runLiveness = async () => {
    const video = videoRef.current;
    if (!video?.videoWidth) { setError({ key: 'cam.err.starting' }); return; }
    setError(null);
    setHint(null);
    setPassed(false);
    setStage('straight');
    setMode('liveness');
    let res;
    try {
      res = await publicService.livenessStart();
    } catch (e) { fail(e); return; }
    tokenRef.current = res.token;
    const startedAt = Date.now();
    let current = res.stage;
    while (mountedRef.current && current !== 'done') {
      if (Date.now() - startedAt > LIVENESS_LIMIT_MS) { fail({ code: 'expired' }); return; }
      const { blob } = await grab(video, FRAME_WIDTH, 0.7);
      if (blob) {
        try {
          const r = await publicService.livenessFrame(tokenRef.current, blob);
          current = r.stage;
          if (!mountedRef.current) return;
          setStage(r.stage);
          setHint(r.hint_code ? { key: `cam.live.hint.${r.hint_code}`, text: r.hint } : null);
        } catch (e) { fail(e); return; }
      }
      await sleep(FRAME_GAP_MS);
    }
    if (!mountedRef.current) return;
    setPassed(true);
    setHint(null);
    setStage('done');
    await sleep(900);                    // time to face the camera again
    if (mountedRef.current) capture();
  };

  const retake = () => {
    onCapture(null, null);
    tokenRef.current = null;
    setPassed(false);
    setVerified(false);
    setPreview('');
    start();
  };

  const stepIndex = stage === 'done' ? 3 : LIVENESS_STEPS.indexOf(stage);
  const hintText = hint ? (t(hint.key) === hint.key ? hint.text : t(hint.key)) : '';

  return (
    <div className={`en-cam ${invalid ? 'bad' : ''}`}>
      <div className="en-cam-stage">
        {mode === 'captured' && <img src={preview} alt={t('cam.alt')} />}
        {['live', 'starting', 'liveness', 'checking'].includes(mode) && (
          <>
            <video ref={videoRef} className="mirror" playsInline muted autoPlay />
            <span className="en-cam-guide" aria-hidden="true" />
            {mode === 'liveness' && (
              <span className="en-cam-prompt" role="status" aria-live="polite">{t(`cam.live.${stage}`)}</span>
            )}
          </>
        )}
        {mode === 'idle' && (
          <span className="en-cam-empty">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 8a2 2 0 0 1 2-2h2.5l1.5-2h6l1.5 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8z" /><circle cx="12" cy="12.5" r="3.5" /></svg>
          </span>
        )}
      </div>

      <div className="en-cam-side">
        {mode === 'captured' && verified && !serverError ? (
          <p className="en-cam-ok" role="status">{t('cam.hint.verified')}</p>
        ) : (
          <p className="en-cam-hint">
            {mode === 'captured' ? t('cam.hint.captured') : mode === 'live' && !passed ? t('cam.live.intro') : t('cam.hint.live')}
          </p>
        )}
        {(mode === 'liveness' || (mode === 'live' && passed)) && (
          <ol className="en-cam-steps" aria-label={t('cam.live.steps')}>
            {['s1', 's2', 's3'].map((k, i) => (
              <li key={k} className={i < stepIndex ? 'done' : i === stepIndex ? 'now' : ''}>{t(`cam.live.${k}`)}</li>
            ))}
          </ol>
        )}
        {mode === 'idle' && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={start}>
            {error ? t('cam.retry') : t('cam.open')}
          </button>
        )}
        {mode === 'starting' && (
          <button type="button" className="btn btn-ghost btn-sm" disabled>{t('cam.waiting')}</button>
        )}
        {mode === 'live' && !passed && (
          <button type="button" className="btn btn-red btn-sm" onClick={runLiveness}>{t('cam.live.start')}</button>
        )}
        {mode === 'live' && passed && (
          <button type="button" className="btn btn-red btn-sm" onClick={capture}>{t('cam.capture')}</button>
        )}
        {mode === 'liveness' && hintText && <p className="en-cam-hint" role="status">{hintText}</p>}
        {(mode === 'checking' || (mode === 'liveness' && stage === 'done')) && (
          <button type="button" className="btn btn-ghost btn-sm" disabled>{t('cam.live.taking')}</button>
        )}
        {mode === 'captured' && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={retake}>{t('cam.retake')}</button>
        )}
        {error && (
          <p className="en-cam-err" role="alert">
            {error.key ? t(error.key) : error.text}{error.detail ? ` (${error.detail})` : ''}
          </p>
        )}
        {!error && serverError && (
          <p className="en-cam-err" role="alert">{serverError}</p>
        )}
      </div>
    </div>
  );
};

export default LiveCamera;
