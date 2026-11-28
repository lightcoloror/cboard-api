#!/usr/bin/env python3
"""Tuyujia SenseVoiceSmall speech server with CTC token confidence and phonetic reranking.

Drop-in compatible with /opt/tuyujia/sensevoice-service/server.py:
  GET  /health
  POST /sensevoice?lang=auto   (body: audio/wav or raw audio bytes; optional header X-Tuyujia-Hotwords)
"""

import argparse
import io
import json
import math
import os
import re
import sys
import tempfile
import threading
import time
import urllib.parse
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from math import gcd

os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("MKL_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")

DEFAULT_MODEL_DIR = os.environ.get(
    "SENSEVOICE_MODEL_DIR",
    "/opt/tuyujia/models/SenseVoiceSmall",
)
HOST = os.environ.get("SENSEVOICE_HOST", "127.0.0.1")
PORT = int(os.environ.get("SENSEVOICE_PORT", "19030"))
LOW_CONFIDENCE_THRESHOLD = float(os.environ.get("SENSEVOICE_LOW_CONF_THRESHOLD", "0.62"))
MAX_AUDIO_BYTES = 10 * 1024 * 1024
MAX_HOTWORDS = 64

try:
    import numpy as np
except ImportError:
    np = None

try:
    from scipy.signal import resample_poly as _scipy_resample_poly
except ImportError:
    _scipy_resample_poly = None

INFERENCE_LOCK = threading.Lock()
MODEL_INSTANCE = None
LANG_TAG_RE = re.compile(r"<\|(yue|zh|en|ja|ko|nospeech|EMO_UNKNOWN|NEUTRAL|HAPPY|SAD|ANGRY|Speech|BGM|Applause|Laughter|Crying|Sneezing|Breath|Cough)\|>", re.I)
SPECIAL_TAG_ANY_RE = re.compile(r"<\|[^|>]+\|>")

# Curated Cantonese & elderly-care ASR confusion pairs -> normalized card vocabulary
CANTONESE_CARE_CONFUSIONS = [
    ("安利", "屙尿", "去厕所 / 粤语近音纠偏"),
    ("阿尿", "屙尿", "去厕所 / 粤语近音纠偏"),
    ("恶尿", "屙尿", "去厕所 / 粤语近音纠偏"),
    ("严查", "饮茶", "喝茶 / 粤语近音纠偏"),
    ("阴茶", "饮茶", "喝茶 / 粤语近音纠偏"),
    ("石药", "食药", "吃药 / 粤语近音纠偏"),
    ("十药", "食药", "吃药 / 粤语近音纠偏"),
    ("食要", "食药", "吃药 / 粤语近音纠偏"),
    ("吃要", "吃药", "近音纠偏"),
    ("无改", "唔该", "请/谢谢 / 粤语近音纠偏"),
    ("吴该", "唔该", "请/谢谢 / 粤语近音纠偏"),
    ("充量", "冲凉", "洗澡 / 粤语近音纠偏"),
    ("冲良", "冲凉", "洗澡 / 粤语近音纠偏"),
    ("眼见合", "眼镜盒", "近音纠偏"),
    ("眼健盒", "眼镜盒", "近音纠偏"),
    ("眼剑盒", "眼镜盒", "近音纠偏"),
    ("眼见", "眼镜", "近音纠偏"),
    ("住听器", "助听器", "近音纠偏"),
    ("主听器", "助听器", "近音纠偏"),
    ("论椅", "轮椅", "近音纠偏"),
    ("轮以", "轮椅", "近音纠偏"),
    ("空付", "空腹", "近音纠偏"),
    ("空副", "空腹", "近音纠偏"),
    ("白开谁", "白开水", "近音纠偏"),
]

# Compact Mandarin / Cantonese homophone & close-syllable buckets for offline hotword rerank
PHONETIC_BUCKET_DEFS = {
    "xiao": "小肖晓筱",
    "lin": "林琳霖临邻",
    "li": "李理里礼丽力立",
    "zhang": "张章长",
    "wang": "王汪忘望",
    "chen": "陈尘晨沉",
    "liu": "刘流留六",
    "huang": "黄皇慌",
    "zhou": "周舟州洲",
    "wu": "吴无五午伍唔",
    "zi": "子紫字自",
    "yan": "眼严言颜演延验",
    "jing": "镜净静井精经惊",
    "he": "盒合喝和河何",
    "shui": "水谁睡税",
    "yao": "药要咬腰遥",
    "chi": "吃迟持池",
    "he2": "喝合盒",
    "cha": "茶查察叉",
    "yin": "饮阴音因",
    "shi": "食石十时实是事",
    "zhu": "助住主猪煮",
    "ting": "听停厅亭",
    "qi": "器气汽起期七",
    "lun": "轮论伦",
    "yi": "椅以医衣一已义意",
    "kai": "开凯慨",
    "chuang": "窗床创",
    "kuan": "款宽",
    "kong": "空控恐",
    "fu": "腹付副扶福服",
    "beizi": "杯被背辈备",
    "tang": "汤糖躺烫",
    "fan": "饭反烦范",
    "niao": "尿鸟",
    "liang": "凉量亮两",
    "chong": "冲充虫重",
    "an": "安按暗案",
    "a": "阿啊呵",
}

CHAR_TO_BUCKETS = {}
for _bucket, _chars in PHONETIC_BUCKET_DEFS.items():
    for _ch in _chars:
        CHAR_TO_BUCKETS.setdefault(_ch, set()).add(_bucket)


def chars_phonetically_close(ch_a: str, ch_b: str) -> bool:
    if ch_a == ch_b:
        return True
    ba = CHAR_TO_BUCKETS.get(ch_a)
    bb = CHAR_TO_BUCKETS.get(ch_b)
    if not ba or not bb:
        return False
    return bool(ba & bb)


def clean_sensevoice_text(raw: str):
    detected_lang = ""
    for m in LANG_TAG_RE.finditer(str(raw or "")):
        tag = m.group(1).lower()
        if tag in ("yue", "zh", "en", "ja", "ko"):
            detected_lang = tag
            break
    text = SPECIAL_TAG_ANY_RE.sub("", str(raw or "")).strip()
    return text, detected_lang


def parse_hotwords_header(raw_header: str):
    if not raw_header:
        return []
    decoded = urllib.parse.unquote(str(raw_header).strip())
    items = []
    if decoded.startswith("["):
        try:
            parsed = json.loads(decoded)
            if isinstance(parsed, list):
                items = [str(x).strip() for x in parsed]
        except Exception:
            items = []
    if not items:
        items = [part.strip() for part in re.split(r"[,，|;\n]+", decoded)]
    seen = set()
    clean = []
    for item in items:
        if not item or len(item) > 20 or item in seen:
            continue
        seen.add(item)
        clean.append(item)
        if len(clean) >= MAX_HOTWORDS:
            break
    return clean


def _to_frame_max_probs(ctc_tensor) -> list:
    """Convert raw CTC log_softmax/logits tensor (B, T, V) or 2D list to per-frame (argmax_id, max_prob)."""
    if ctc_tensor is None:
        return []
    # Support both PyTorch tensors and pure-Python nested lists for unit testing
    if hasattr(ctc_tensor, "detach"):
        t = ctc_tensor.detach()
        if t.ndim == 3:
            t = t[0]
        rows = t.float().cpu().tolist()
    else:
        rows = ctc_tensor
        if rows and isinstance(rows[0], list) and rows[0] and isinstance(rows[0][0], list):
            rows = rows[0]

    frames = []
    for logits in rows:
        if not logits:
            continue
        max_val = max(logits)
        # Heuristic: log_softmax outputs have max_val <= 0 and sum(exp) ~= 1.0
        if max_val <= 0.0:
            exps = [math.exp(max(v, -40.0)) for v in logits]
            s = sum(exps)
            if 0.90 <= s <= 1.10:
                best_idx = max(range(len(exps)), key=lambda i: exps[i])
                frames.append((best_idx, min(1.0, max(0.0, exps[best_idx]))))
                continue
        exps = [math.exp(v - max_val) for v in logits]
        s = sum(exps) or 1.0
        best_idx = max(range(len(exps)), key=lambda i: exps[i])
        frames.append((best_idx, min(1.0, max(0.0, exps[best_idx] / s))))
    return frames


def compute_span_confidences(
    text: str,
    timestamps,
    words,
    ctc_tensor,
    audio_sec: float = 0.0,
    threshold: float = LOW_CONFIDENCE_THRESHOLD,
):
    """Align CTC frame probabilities to word/character spans."""
    frames = _to_frame_max_probs(ctc_tensor)
    if not text:
        return 1.0 if not frames else 0.0, [], []

    # Prepare spans from words + timestamps if aligned, otherwise character spans across audio duration
    clean_words = []
    if isinstance(words, list) and words:
        for w in words:
            wt = SPECIAL_TAG_ANY_RE.sub("", str(w or "")).strip()
            if wt:
                clean_words.append(wt)

    spans_raw = []
    if isinstance(timestamps, list) and timestamps and isinstance(timestamps[0], (list, tuple)):
        n = len(timestamps)
        if clean_words and len(clean_words) == n:
            for wt, ts in zip(clean_words, timestamps):
                spans_raw.append((wt, float(ts[0]), float(ts[1])))
        elif len(text) > 0:
            # Distribute timestamps across characters
            total_t = min(n, len(text))
            for idx in range(total_t):
                ts = timestamps[idx]
                spans_raw.append((text[idx], float(ts[0]), float(ts[1])))
    if not spans_raw:
        total_ms = max(len(frames) * 60.0, audio_sec * 1000.0, float(len(text) * 180))
        step = total_ms / max(1, len(text))
        for i, ch in enumerate(text):
            if ch.isspace():
                continue
            spans_raw.append((ch, round(i * step, 1), round((i + 1) * step, 1)))

    num_frames = len(frames)
    total_ms = max(
        (spans_raw[-1][2] if spans_raw else 0.0),
        audio_sec * 1000.0,
        num_frames * 60.0,
        1.0,
    )
    frame_ms = total_ms / num_frames if num_frames > 0 else 60.0

    spans = []
    for sp_text, st, ed in spans_raw:
        if re.fullmatch(r"[\W_]+", sp_text, re.U):
            continue
        conf = 0.9
        if num_frames > 0:
            f0 = max(0, min(num_frames - 1, int(math.floor(st / frame_ms))))
            f1 = max(f0 + 1, min(num_frames, int(math.ceil(ed / frame_ms))))
            window = frames[f0:f1]
            non_blank = [p for tid, p in window if tid != 0]
            probs = non_blank if non_blank else [p for _, p in window]
            conf = sum(probs) / len(probs) if probs else 0.5
        conf = round(max(0.0, min(1.0, conf)), 4)
        spans.append(
            {
                "text": sp_text,
                "start_ms": int(round(st)),
                "end_ms": int(round(ed)),
                "confidence": conf,
                "low_confidence": conf < threshold,
            }
        )

    if spans:
        avg_conf = round(sum(s["confidence"] for s in spans) / len(spans), 4)
    elif frames:
        non_blank = [p for tid, p in frames if tid != 0]
        probs = non_blank if non_blank else [p for _, p in frames]
        avg_conf = round(sum(probs) / len(probs), 4) if probs else 0.85
    else:
        avg_conf = 0.85

    low_spans = [s for s in spans if s["low_confidence"]]
    return avg_conf, spans, low_spans


def _window_phonetic_score(seg_a: str, seg_b: str) -> float:
    if len(seg_a) != len(seg_b) or not seg_a:
        return 0.0
    matches = 0
    exact = 0
    for ca, cb in zip(seg_a, seg_b):
        if ca == cb:
            exact += 1
            matches += 1
        elif chars_phonetically_close(ca, cb):
            matches += 1
        else:
            return 0.0
    if exact == len(seg_a):
        return 0.0
    return matches / len(seg_a)


def build_phonetic_suggestions(text: str, low_confidence_spans, hotwords, detected_lang: str = ""):
    if not text:
        return []
    low_chars = "".join(s.get("text", "") for s in (low_confidence_spans or []))
    suggestions = []
    seen_pairs = set()

    def add_suggestion(orig: str, sugg: str, reason: str, confidence: float, source: str):
        key = (orig, sugg)
        if not orig or not sugg or orig == sugg or key in seen_pairs:
            return
        seen_pairs.add(key)
        suggestions.append(
            {
                "original": orig,
                "suggested": sugg,
                "replacement_text": text.replace(orig, sugg, 1),
                "reason": reason,
                "confidence": round(confidence, 3),
                "source": source,
            }
        )

    # 1. Curated Cantonese / elderly-care phonetic confusion rules
    for wrong, right, reason in CANTONESE_CARE_CONFUSIONS:
        if wrong in text:
            # Skip if already contains the target right word around it (e.g. don't corrupt clean words)
            has_low = any(ch in low_chars for ch in wrong) if low_chars else False
            conf_score = 0.88 if (has_low or detected_lang == "yue") else 0.78
            add_suggestion(wrong, right, reason, conf_score, "cantonese_care")

    # 2. Hotword phonetic near-match & substring boundary disambiguation (e.g. 小林 vs 小林子)
    for hw in hotwords or []:
        if not hw or len(hw) < 2:
            continue
        # Bound overlapping near-match: e.g. text has '小林子' while board hotword is '小林' (and neither substring overlap already exists identically without ambiguity)
        if hw in text:
            # Check if text actually contains a longer superstring sibling in hotwords? Nothing to replace if hw exact unless another hotword is strictly prefix-ambiguous; skip exact
            continue
        hw_len = len(hw)
        if hw_len <= len(text):
            for i in range(0, len(text) - hw_len + 1):
                seg = text[i : i + hw_len]
                score = _window_phonetic_score(seg, hw)
                if score >= 0.99:
                    has_low = any(ch in low_chars for ch in seg)
                    if has_low or score >= 1.0:
                        add_suggestion(
                            seg,
                            hw,
                            f"热词近音匹配 ({hw})",
                            0.85 if has_low else 0.72,
                            "hotword_phonetic",
                        )
                        break

    # Prioritize Cantonese/hotword phonetic fixes touching low-confidence spans, cap at 5
    suggestions.sort(key=lambda x: x["confidence"], reverse=True)
    return suggestions[:5]


def resample_16k(audio, orig_sr: int):
    if orig_sr == 16000:
        return audio.astype(np.float32)
    if _scipy_resample_poly is not None:
        divisor = gcd(orig_sr, 16000)
        return _scipy_resample_poly(audio, 16000 // divisor, orig_sr // divisor).astype(np.float32)
    target_len = max(1, int(len(audio) * 16000 / orig_sr))
    return np.interp(np.linspace(0, len(audio), target_len, endpoint=False), np.arange(len(audio)), audio).astype(np.float32)


def _decode_pcm_wav_16k(wav_bytes: bytes):
    if np is None:
        return None, None
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            sr = wf.getframerate()
            ch = wf.getnchannels()
            sw = wf.getsampwidth()
            num_frames = wf.getnframes()
            if sw != 2 or sr <= 0 or num_frames <= 0:
                return None, None
            dur_s = num_frames / float(sr)
            if dur_s > 15.0:
                raise ValueError(f"Unsupported audio duration: {dur_s:.2f}s")
            frames = wf.readframes(num_frames)
        if not frames:
            return None, None
        int16 = np.frombuffer(frames, dtype="<i2")
        if ch > 1:
            int16 = int16.reshape(-1, ch).mean(axis=1).astype(np.int16)
        f32 = int16.astype(np.float32) / 32768.0
        wav16k = resample_16k(f32, sr)
        return wav16k, round(len(wav16k) / 16000.0, 2)
    except wave.Error:
        return None, None


def _generate_with_ctc(model, model_input, lang: str):
    captured_ctc = []
    hook_handle = None
    ctc_mod = getattr(getattr(model, "model", None), "ctc", None)

    def _ctc_hook(_mod, _inp, output):
        captured_ctc.append(output)

    with INFERENCE_LOCK:
        if ctc_mod is not None and hasattr(ctc_mod, "register_forward_hook"):
            hook_handle = ctc_mod.register_forward_hook(_ctc_hook)
        try:
            try:
                res = model.generate(
                    input=model_input,
                    cache={},
                    language=lang or "auto",
                    use_itn=True,
                    output_timestamp=True,
                    batch_size_s=60,
                    merge_vad=True,
                    merge_length_s=15,
                )
            except TypeError:
                res = model.generate(
                    input=model_input,
                    language=lang or "auto",
                    use_itn=True,
                )
        finally:
            if hook_handle is not None:
                hook_handle.remove()
    first = res[0] if isinstance(res, list) and res else (res or {})
    return first, (captured_ctc[0] if captured_ctc else None)


def run_sensevoice_inference(model, wav_bytes: bytes, lang: str = "auto", hotwords=None):
    hotwords = list(hotwords or [])
    wav16k, pcm_dur_sec = _decode_pcm_wav_16k(wav_bytes)
    tmp_path = None
    if wav16k is None:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp.write(wav_bytes)
            tmp_path = tmp.name
        model_input = tmp_path
        audio_sec = round(max(0, len(wav_bytes) - 44) / 32000.0, 2)
    else:
        model_input = wav16k
        audio_sec = pcm_dur_sec

    try:
        t0 = time.time()
        first, ctc_tensor = _generate_with_ctc(model, model_input, lang or "auto")
        raw_text = str(first.get("text") or "")
        text, detected_lang = clean_sensevoice_text(raw_text)

        # Preserve production fallback: retry zh when auto outputs no CJK chars
        if (lang or "auto") == "auto" and not re.search(r"[\u4e00-\u9fff]", text):
            first_zh, ctc_zh = _generate_with_ctc(model, model_input, "zh")
            raw_zh = str(first_zh.get("text") or "")
            text_zh, lang_zh = clean_sensevoice_text(raw_zh)
            if re.search(r"[\u4e00-\u9fff]", text_zh):
                first, ctc_tensor = first_zh, ctc_zh
                raw_text, text = raw_zh, text_zh
                detected_lang = lang_zh or "zh"

        elapsed_ms = int((time.time() - t0) * 1000)
        timestamps = first.get("timestamp") or []
        words = first.get("words") or []

        avg_conf, spans, low_spans = compute_span_confidences(
            text=text,
            timestamps=timestamps,
            words=words,
            ctc_tensor=ctc_tensor,
            audio_sec=audio_sec,
        )
        phonetic_suggestions = build_phonetic_suggestions(
            text=text,
            low_confidence_spans=low_spans,
            hotwords=hotwords,
            detected_lang=detected_lang,
        )

        return {
            "text": text,
            "raw": raw_text,
            "detectedLang": detected_lang,
            "duration": audio_sec,
            "cost_ms": round(float(elapsed_ms), 1),
            "elapsed_ms": elapsed_ms,
            "audio_sec": audio_sec,
            "avg_confidence": avg_conf,
            "spans": spans,
            "low_confidence_spans": low_spans,
            "phonetic_suggestions": phonetic_suggestions,
        }
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def make_handler(model_getter):
    class SenseVoiceHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            # Intentionally avoid logging headers / hotwords
            sys.stdout.write("[sensevoice] %s\n" % (format % args))
            sys.stdout.flush()

        def _send_cors_headers(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Content-Type, Authorization, X-Requested-With, X-Tuyujia-Hotwords",
            )

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/")
            if path in ("/health", "/sensevoice/health", "/api/sensevoice/health", "/api/health"):
                model = model_getter()
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "ok": model is not None,
                        "service": "SenseVoiceSmall",
                        "threads": 2,
                        "ctcConfidence": True,
                        "phoneticRerank": True,
                    },
                )
                return
            self._send_json(404, {"error": "not found"})

        def do_POST(self):
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/")
            if path not in ("/sensevoice", "/api/sensevoice", ""):
                self._send_json(404, {"error": "not found"})
                return

            length = int(self.headers.get("Content-Length") or "0")
            if length < 44 or length > MAX_AUDIO_BYTES:
                self._send_json(400, {"error": "invalid audio size"})
                return

            wav_bytes = self.rfile.read(length)
            qs = urllib.parse.parse_qs(parsed.query)
            lang = (qs.get("lang") or ["auto"])[0]
            hotwords = parse_hotwords_header(self.headers.get("X-Tuyujia-Hotwords", ""))

            model = model_getter()
            if model is None:
                self._send_json(503, {"error": "model not ready"})
                return

            try:
                result = run_sensevoice_inference(model, wav_bytes, lang=lang, hotwords=hotwords)
                self._send_json(200, result)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

    return SenseVoiceHandler


def load_sensevoice_model(model_dir: str = DEFAULT_MODEL_DIR):
    try:
        import torch
        torch.set_num_threads(2)
    except ImportError:
        pass
    from funasr import AutoModel as FunAsrAutoModel

    model_target = model_dir if os.path.exists(model_dir) else "iic/SenseVoiceSmall"
    print(f"[sensevoice] Loading model from {model_target}...", flush=True)
    model = FunAsrAutoModel(
        model=model_target,
        trust_remote_code=False,
        device="cpu",
        disable_update=True,
        ncpu=2,
    )
    if np is not None:
        try:
            model.generate(input=np.zeros(16000, dtype=np.float32), language="auto", use_itn=True)
        except Exception:
            pass
    return model


def main():
    global MODEL_INSTANCE
    parser = argparse.ArgumentParser(description="SenseVoiceSmall Cloud HTTP Service")
    parser.add_argument("--host", default=HOST, help="Binding host")
    parser.add_argument("--port", type=int, default=PORT, help="Binding port")
    parser.add_argument("--model-path", default=DEFAULT_MODEL_DIR, help="Model directory or ModelScope ID")
    args = parser.parse_args()

    MODEL_INSTANCE = load_sensevoice_model(args.model_path)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(lambda: MODEL_INSTANCE))
    print(f"[sensevoice] Listening on http://{args.host}:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
