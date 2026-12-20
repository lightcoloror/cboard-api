# Resumable communication audio

Use the usual user or admin Bearer token. All paths below are relative to
`/gpt/communication`. The server derives account scope from the token.

| Method and path | Request | Success |
| --- | --- | --- |
| `POST /audio-uploads/:audioId` | JSON with `sha256`, `totalBytes`, `contentType`, `turnId`, `generation` and optional `purpose` (`picture` \| `price`) | Current session, including any issued `recognitionGrant` (`omni-asr-v1`) and existing receipt if sealed |
| `GET /audio-uploads/:audioId` | Empty | Current session and any available recognition result |
| `HEAD /audio-uploads/:audioId` | Empty | `Upload-Offset`, `Upload-Length` and `Upload-Status`. Sealed sessions also expose `Audio-Receipt`, `Recognition-Id` and `Recognition-Status`. |
| `PUT /audio-uploads/:audioId` | Raw bytes as `application/octet-stream`, with `Upload-Offset` and `X-Chunk-Sha256` headers | JSON with the acknowledged `uploadOffset` |
| `POST /audio-uploads/:audioId/commit` | Empty for legacy dialect ASR; `{ route: 'omni', purpose, timeoutMs }` or `{ route: 'asr', recognitionId }` for `omni-asr-v1`. Send existing Care funding headers when Care billing is enabled. | Sealed session with stable `audioReceipt`, `recognitionId` and active `recognitionRoute` |
| `POST /turns/:turnId/interrupt` | JSON with `generation`, `opId` and optional `playedPrefix` | `revoked`, `opId` and `activeFloorGeneration` |

Use zero-based byte offsets, nonnegative integer generations and hex SHA-256
digests. Audio is limited to 3 MiB per session and 512 KiB per chunk, subject
to the configured audio providers' format and input limits. On
`409 UPLOAD_OFFSET_CONFLICT`, resume at the offset in the response. Retrying an
accepted chunk returns that chunk's original ACK, so use GET or HEAD for the
current offset if multiple sends are outstanding.

## Semantic audio protocol (`omni-asr-v1`) and fallback

When a server-side `authorizeRecording` policy is configured, the caller is a
signed-in non-`guest` account, `purpose` is `picture` or `price` (other values
return `400 INVALID_RECOGNITION_PURPOSE`; altering `purpose` on an existing
session returns `409 UPLOAD_METADATA_CONFLICT`), and both Omni audio and dialect
ASR providers are configured, `POST /audio-uploads/:audioId` includes:

```json
{
  "recognitionGrant": {
    "protocol": "omni-asr-v1",
    "accountScope": "<accountId>",
    "audioId": "<audioId>",
    "purpose": "picture",
    "authorized": true,
    "omniAudioConfigured": true,
    "asrFallback": true
  }
}
```

Client-supplied authorization flags, account overrides, board items or private
vocabulary are never accepted as consent or forwarded to the Omni provider.
Without a server-side `authorizeRecording` policy or dual-provider readiness,
no grant is issued and sending `route` on commit returns
`403 NO_RECOGNITION_GRANT`, keeping legacy dialect ASR callers 100% compatible.

1. **Primary Omni commit**: send `{ route: 'omni', purpose, timeoutMs }` where
   `purpose` matches the session and `timeoutMs` is `9000` for `picture` or
   `2400` for `price` (`409 INVALID_OMNI_REQUEST` otherwise). The claimed job is
   metered as `understandCommunicationOmniAudio` across enhancement points, the
   shared global daily AI token budget and Care weekly ledger (when enabled).
   Only verified audio bytes, `purpose` and an abort signal reach the provider.
2. **Same-recording ASR fallback (`5` minutes)**: if Omni completes with
   `needClarify: true` or no local board match, or fails with `OMNI_TIMEOUT` or
   `OMNI_UNAVAILABLE`, send `{ route: 'asr', recognitionId }` with header
   `Idempotency-Key: <audioId>-asr` within 5 minutes (`300000 ms`) to reuse the
   retained verified bytes under the same `audioReceipt` and `recognitionId`
   without a second upload (`409 INVALID_FALLBACK_ID` on mismatched ID/key;
   `409 FALLBACK_NOT_AVAILABLE` after expiry or non-fallback errors such as
   `400`, `403`, `422`, `429` or `RECOGNITION_OUTCOME_UNKNOWN`). The fallback
   claim is metered independently as `recognizeCommunicationDialectAudio`.

## Statuses, turn interruption and retention

`recognitionStatus` is `queued`, `running`, `completed`, `failed` or `revoked`
after sealing (or immediately `revoked` when `authorizeRecording` denies or a
protected upload is interrupted while `uploading`). For legacy ASR sessions, if
commit returns `queued`, retry commit to claim the same task; for `omni-asr-v1`,
expired semantic leases settle to terminal `failed` with
`RECOGNITION_OUTCOME_UNKNOWN` without automatic re-dispatch, while unstarted or
over-capacity `asr` fallback claims settle to `ASR_NOT_STARTED` or
`ASR_CAPACITY_EXCEEDED`. Poll GET for a `running` task. A completed status
includes `recognitionResult`; a failed status includes `recognitionError`.

Send `X-Turn-Id` and `X-Turn-Generation` together for turn-bound requests to
the existing dialect ASR, Omni audio, sentence generation, resegmentation,
dialect normalization, edit-phrase, visual and speech endpoints. An interrupted
generation returns `409 TURN_REVOKED`; use the returned floor when starting a
new generation. Interrupting a turn purges retained audio bytes and recognition
outputs for both `sealed` sessions and `uploading` `protectedRecording` sessions
across memory and shared MongoDB storage.

Uploads expire after 30 minutes idle and sealed receipts after 24 hours.
Retained Omni fallback bytes are cleared immediately upon ASR completion,
revocation, or the next transaction/read at or after the 5-minute fallback
window (persisting cleanup even when the triggering request fails with a
conflict or authorization error), and are bounded overall by the 24-hour sealed
session TTL.
