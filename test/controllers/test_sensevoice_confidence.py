import http.client
import io
import json
import sys
import threading
import unittest
import urllib.parse
import wave
from http.server import ThreadingHTTPServer
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import sensevoiceServer as sv  # noqa: E402


class FakeCtcModule:
    def __init__(self, logits_seq):
        self._logits_seq = logits_seq
        self._hooks = []

    def register_forward_hook(self, fn):
        self._hooks.append(fn)

        class Handle:
            def __init__(self, outer):
                self._outer = outer

            def remove(self):
                if fn in self._outer._hooks:
                    self._outer._hooks.remove(fn)

        return Handle(self)

    def emit(self):
        for fn in list(self._hooks):
            fn(self, (), self._logits_seq)


class FakeInnerModel:
    def __init__(self, logits_seq):
        self.ctc = FakeCtcModule(logits_seq)


class StubSenseVoiceModel:
    def __init__(self, raw_text, timestamps, words, logits_seq):
        self.model = FakeInnerModel(logits_seq)
        self._raw_text = raw_text
        self._timestamps = timestamps
        self._words = words

    def generate(self, **kwargs):
        self.model.ctc.emit()
        return [
            {
                "text": self._raw_text,
                "timestamp": self._timestamps,
                "words": self._words,
            }
        ]


class SenseVoiceConfidenceTests(unittest.TestCase):
    def test_extracts_low_confidence_spans_and_cantonese_care_rerank(self):
        # 6 frames @ 60ms = 360ms: first two high conf (~0.92), middle two low conf (~0.34), last two high
        logits = [
            [-2.5, -0.08, -3.0, -3.5],  # 想 (~0.92)
            [-2.5, -0.08, -3.0, -3.5],
            [-1.3, -1.08, -1.2, -1.5],  # 安 (max prob ~0.34 < 0.62)
            [-1.3, -1.08, -1.2, -1.5],  # 利 (max prob ~0.34 < 0.62)
            [-2.5, -0.08, -3.0, -3.5],
        ]
        stub = StubSenseVoiceModel(
            raw_text="<|yue|><|Speech|>想安利",
            timestamps=[[0, 120], [120, 200], [200, 300]],
            words=["想", "安", "利"],
            logits_seq=[logits],
        )
        res = sv.run_sensevoice_inference(stub, b"RIFF" + b"\x00" * 9600, lang="auto")
        self.assertEqual(res["text"], "想安利")
        self.assertEqual(res["detectedLang"], "yue")
        self.assertLess(res["avg_confidence"], 0.85)
        low_texts = [s["text"] for s in res["low_confidence_spans"]]
        self.assertIn("安", low_texts)
        self.assertIn("利", low_texts)
        self.assertTrue(
            any(s["suggested"] == "屙尿" and s["replacement_text"] == "想屙尿" for s in res["phonetic_suggestions"]),
            f"Expected 屙尿 suggestion in {res['phonetic_suggestions']}",
        )

    def test_cantonese_glasses_case_and_hotword_phonetic_match(self):
        # 4 frames: 眼 见 合 -> low confidence + family hotword '小林' vs ASR '小临'
        low_row = [-1.4, -1.1, -1.3, -1.4]
        stub = StubSenseVoiceModel(
            raw_text="<|zh|><|Speech|>小临拿眼见合",
            timestamps=[[0, 60], [60, 120], [120, 180], [180, 240], [240, 300], [300, 360]],
            words=["小", "临", "拿", "眼", "见", "合"],
            logits_seq=[[low_row, low_row, [-2.5, -0.05, -3.0, -3.0], low_row, low_row, low_row]],
        )
        res = sv.run_sensevoice_inference(
            stub,
            b"RIFF" + b"\x00" * 12000,
            lang="auto",
            hotwords=["小林", "血压计"],
        )
        sugg_pairs = [(s["original"], s["suggested"], s["replacement_text"]) for s in res["phonetic_suggestions"]]
        self.assertIn(("眼见合", "眼镜盒", "小临拿眼镜盒"), sugg_pairs)
        self.assertIn(("小临", "小林", "小林拿眼见合"), sugg_pairs)

    def test_http_endpoint_parses_hotwords_and_returns_metadata(self):
        low_row = [-1.4, -1.1, -1.3, -1.4]
        stub = StubSenseVoiceModel(
            raw_text="<|yue|>严查",
            timestamps=[[0, 100], [100, 200]],
            words=["严", "查"],
            logits_seq=[[low_row, low_row, low_row, low_row]],
        )
        server = ThreadingHTTPServer(("127.0.0.1", 0), sv.make_handler(lambda: stub))
        port = server.server_address[1]
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        conn = None
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/sensevoice/health")
            hresp = conn.getresponse()
            hpayload = json.loads(hresp.read().decode("utf-8"))
            self.assertEqual(hresp.status, 200)
            self.assertEqual(hpayload["status"], "ok")
            self.assertEqual(hpayload["service"], "SenseVoiceSmall")
            self.assertTrue(hpayload["ctcConfidence"])

            # Valid 48kHz 0.5s PCM WAV to verify resample_16k + legacy/v2 fields
            buf = io.BytesIO()
            with wave.open(buf, "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(48000)
                wf.writeframes(b"\x00\x00" * 24000)
            wav_bytes = buf.getvalue()

            headers = {
                "Content-Type": "audio/wav",
                "X-Tuyujia-Hotwords": urllib.parse.quote(json.dumps(["小林", "饮茶"])),
            }
            conn.request("POST", "/sensevoice?lang=auto", body=wav_bytes, headers=headers)
            resp = conn.getresponse()
            payload = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertEqual(payload["text"], "严查")
            self.assertEqual(payload["detectedLang"], "yue")
            self.assertEqual(payload["duration"], 0.5)
            self.assertIn("cost_ms", payload)
            self.assertTrue(len(payload["low_confidence_spans"]) >= 1)
            self.assertEqual(payload["phonetic_suggestions"][0]["suggested"], "饮茶")
        finally:
            if conn is not None:
                conn.close()
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
