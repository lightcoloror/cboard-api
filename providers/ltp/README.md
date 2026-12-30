# Local live LTP context provider

Updated 2026-11-05, Codex (GPT-6; precise runtime model not independently verified).

This optional local provider adapts the existing HIT-SCIR/ltp FastAPI example
(`python/interface/examples/server.py`, commit
`1f042d48b0a785ff7875b2e63c1439ef8c78995c`), the native LTP pipeline and Jieba.
The CBoard receiver still owns candidate choice, assistance, explicit confirmation,
history and repair. LTP supplies boundary evidence only; it cannot confirm identity,
an action or that a user understood a message. There is no model training.

Use the isolated, verified runtime and local model from the completed research:

```powershell
& 'D:\used-by-codex\outputs\tuyujia-ltp-context-repair-20261105\runtime\Scripts\python.exe' -X utf8 -B 'D:\used-by-codex\outputs\tuyujia-ltp-live-integration-20261105\start_live_server.py'
```

The launcher starts one temporary loopback worker on `127.0.0.1:18763`. It does not
install a service, download at inference time or modify system Python. Check the
port before restarting. The frozen model is `LTP/small`, revision
`dea87bf0da3c5d054bbd426a78d7fa9efd347799`; weight SHA-256:
`a64f412c8fc2181d228d1bea7da15f391dfe395f9073f97da250054f847869dc`.
`requirements.txt` records dependencies; acquisition receipts and mirror URLs live
in the linked task output. The launcher currently depends on those local research
runtime directories; it is not a portable installer.

To opt into live context in a local CBoard build/start, set these **before** CRA:

```powershell
$env:REACT_APP_COMMUNICATION_CONTEXT_URL='http://127.0.0.1:18763/api/context'
$env:REACT_APP_COMMUNICATION_CONTEXT_POLICY='pos'
```

The existing `CommunicationSupportPanel` passes this configured requester to
`ReceiverLoopPanel`. Without configuration the original local path remains
available. Policy `dep` is retained for comparison; frozen CX05 fails with it.
The test launcher allows CORS from `http://localhost:3000` and
`http://127.0.0.1:3000`. Other local origins require an explicit launcher setting.
The open-context/browser test launcher additionally allows its exact local origin
on port 18864. CORS accepts Content-Type and the three correlation headers added
by existing Application Insights instrumentation (Request-Context, Request-Id,
Traceparent); credentials and wildcard origins remain disabled. Whitespace-only
Jieba words are excluded before native model tokenization, while original source
text and UTF-16 offsets are preserved. See the 2026-11-05 open-context report for
the original browser-preflight and newline failures and their independent reruns.
HTTPS pages calling HTTP loopback, devices, webviews and remote deployment are
not validated by this local integration.

`POST /api/context` accepts only `inputText`, `registeredNames`, `requestId`,
`policy`. Literal full names protect token boundaries; remaining text uses public
Jieba `HMM=False`, followed by native pretrained LTP POS/DEP. Each POST runs the
model afresh; no prediction/result cache exists. The model instance and **public**
Jieba dictionary may remain loaded. The only cache file is public Jieba startup
data, never private names or predictions. Names are not inserted in its dictionary.
No request-body/access logging is enabled. Images and person IDs never enter this
request. `GET /health` exposes model hash/revision, inference count and instance ID.

The browser adapter uses Fetch/AbortSignal with a bounded timeout and per-operation
version/scope guard. A new run, changed source/boards or unmount invalidates the old
result. Explicit cancellation also settles when a transport ignores AbortSignal.
Failures use this run's local baseline. The raw LTP record exists only around one
synchronous receiver rebuild and is cleared in `finally`; confirmed product history
can be reopened without re-inference. Existing raw-text draft saving is preserved.

Intent / decision / reason / evidence / scope for every adaptation, actual HTTP
receipts, frozen matrix and limits:
`D:\used-by-codex\outputs\tuyujia-ltp-live-integration-20261105\REPORT.md` and
`ADAPTATIONS.md`. Tests use synthetic people and storage. No real device, patient,
clinical comprehension or production deployment claim is made.
